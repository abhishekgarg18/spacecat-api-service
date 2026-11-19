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
import { readFileSync } from 'node:fs';
import { expect } from 'chai';
import { evaluateSnapshotFlag } from '../../../src/feature-flag-service/evaluation/evaluator.js';
import {
  ORG, BRAND, TIME, LATER, selection, context, snapshot, addRule, inGroup, group, slot, unset,
} from './helpers.js';

const vectors = JSON.parse(readFileSync(new URL(
  '../../fixtures/feature-flag-service/v1/semantics.json',
  import.meta.url,
))).precedence;
describe('strict new-store evaluator', () => {
  for (const vector of vectors) {
    it(`executes frozen precedence ${vector.id}`, () => {
      const { input, expected } = vector;
      const s = snapshot();
      Object.assign(s.definition, input.definition, { name: selection.name });
      s.definition.sourceChangedAt.rules = Object.fromEntries(s.definition.rules.map((r) => [r.id,
        TIME]));
      const ctx = input.context;
      const scope = s.definition.selfService?.scope;
      s.slots = {};
      if (ctx.organizationId) {
        s.slots.managedOrganization = Object.hasOwn(
          input.managed,
          'organization',
        ) ? slot(input.managed.organization) : unset();
      }
      if (ctx.brandId) {
        s.slots.managedBrand = Object.hasOwn(input.managed, 'brand') ? slot(input.managed.brand) : unset();
      }
      if (ctx.organizationId && (scope === 'organization' || (scope === 'brand' && ctx.brandId))) {
        s.slots.selfService = Object.hasOwn(input.choices, scope)
          ? slot(input.choices[scope]) : unset();
      }
      s.groups = Object.entries(input.groups).map(([groupId, g]) => ({
        ...group(
          g.present,
          '2',
          g.kind,
        ),
        groupId,
      }));
      const result = evaluateSnapshotFlag(selection, ctx, s);
      if (expected.error) {
        expect(result).to.deep.equal({ status: 'error', code: expected.error });
      } else {
        expect(result).to.include({ status: 'ok', ...expected });
      }
    });
  }
  const integrityCases = [
    {
      name: 'missing managed organization tombstone',
      prepare: () => snapshot(),
      corrupt: (data) => Reflect.deleteProperty(data.slots, 'managedOrganization'),
      code: 'STORAGE_UNAVAILABLE',
    },
    {
      name: 'missing managed brand tombstone',
      prepare: () => snapshot(),
      corrupt: (data) => Reflect.deleteProperty(data.slots, 'managedBrand'),
      code: 'STORAGE_UNAVAILABLE',
    },
    ...['organization', 'brand'].map((scope) => ({
      name: `missing active ${scope} choice observation`,
      prepare: () => {
        const data = snapshot();
        data.definition.selfService = { scope };
        data.slots.selfService = unset();
        return data;
      },
      corrupt: (data) => Reflect.deleteProperty(data.slots, 'selfService'),
      code: 'STORAGE_UNAVAILABLE',
    })),
    ...['organizationId', 'brandId', 'siteId'].map((field) => ({
      name: `unnormalized ${field}`,
      targeting: { ...context, [field]: 'aaaaaaaa-abcd-4abc-8abc-abcdefabcdef' },
      prepare: () => snapshot(),
      corrupt: (_data, ctx) => Object.assign(ctx, { [field]: ctx[field].toUpperCase() }),
      code: 'INVALID_CONTEXT',
    })),
    {
      name: 'snapshot selection name mismatch',
      prepare: () => snapshot(),
      corrupt: (data) => Object.assign(data, { name: 'llmo.other' }),
      code: 'STORAGE_UNAVAILABLE',
    },
    {
      name: 'definition selection name mismatch',
      prepare: () => snapshot(),
      corrupt: (data) => Object.assign(data.definition, { name: 'llmo.other' }),
      code: 'STORAGE_UNAVAILABLE',
    },
    {
      name: 'duplicate rule IDs',
      prepare: () => addRule(snapshot(), [{ op: 'eq', attribute: 'tier', value: 'pilot' }]),
      corrupt: (data) => {
        data.definition.rules.push(structuredClone(data.definition.rules[0]));
        Object.assign(data.definition.sourceChangedAt, { rules: { pilot: TIME, extra: TIME } });
      },
      code: 'INVALID_CONFIGURATION',
      result: true,
    },
    ...['missing', 'extra', 'mismatched'].map((kind) => ({
      name: `${kind} rule source-time identity`,
      prepare: () => addRule(snapshot(), [{ op: 'eq', attribute: 'tier', value: 'pilot' }]),
      corrupt: (data) => {
        const sources = {
          missing: {}, extra: { pilot: TIME, extra: TIME }, mismatched: { other: TIME },
        };
        Object.assign(data.definition.sourceChangedAt, { rules: sources[kind] });
      },
      code: 'INVALID_CONFIGURATION',
      result: true,
    })),
    ...[
      ['kind', 'organization'], ['present', true], ['membershipVersion', '2'], ['changedAt', LATER],
    ].map(([field, value]) => ({
      name: `conflicting duplicate group ${field}`,
      prepare: () => snapshot({ groups: [group(false), group(false)] }),
      corrupt: (data) => Object.assign(data.groups[1], { [field]: value }),
      code: 'STORAGE_UNAVAILABLE',
    })),
  ];
  for (const testCase of integrityCases) {
    it(`rejects integrity corruption precisely: ${testCase.name}`, () => {
      const data = testCase.prepare();
      const targeting = { ...(testCase.targeting || context) };
      expect(evaluateSnapshotFlag(selection, targeting, data).status).to.equal('ok');
      testCase.corrupt(data, targeting);
      if (testCase.result) {
        expect(evaluateSnapshotFlag(selection, targeting, data))
          .to.deep.equal({ status: 'error', code: testCase.code });
      } else {
        try {
          evaluateSnapshotFlag(selection, targeting, data);
          expect.fail('integrity guard must reject');
        } catch (error) {
          expect(error.code).to.equal(testCase.code);
        }
      }
    });
  }
  it('covers the complete Boolean kill/brand/org/choice truth table including unset', () => {
    for (const disabled of [true, false]) {
      for (const brand of [undefined, true, false]) {
        for (const org of [undefined, true, false]) {
          for (const choice of [undefined, true, false]) {
            const s = addRule(snapshot(), [inGroup]);
            s.definition.disabled = disabled;
            s.definition.selfService = { scope: 'brand' };
            s.slots = {
              managedBrand: brand === undefined ? unset() : slot(brand),
              managedOrganization: org === undefined ? unset() : slot(org),
              selfService: choice === undefined ? unset() : slot(choice),
            };
            s.groups = [group(true)];
            const result = evaluateSnapshotFlag(selection, context, s);
            const value = disabled ? false : brand ?? org ?? choice ?? true;
            expect(result).to.include({ status: 'ok', value });
          }
        }
      }
    }
  });
  for (const [type, value] of [
    ['boolean', false], ['int', -Number.MAX_SAFE_INTEGER], ['uint', Number.MAX_SAFE_INTEGER],
    ['double', Number.MAX_VALUE], ['string', '😀'.repeat(4096)], ['string', ''],
    ['string', '{"opaque":true}'], ['string', '\\u0000'],
  ]) {
    it(`preserves ${type} scalar without coercion (${String(value).length} units)`, () => {
      const s = snapshot();
      Object.assign(s.definition, { type, defaultValue: value, disabledValue: value });
      expect(evaluateSnapshotFlag(
        { ...selection, expectedType: type },
        context,
        s,
      )).to.include({ status: 'ok', type, value });
    });
  }
  for (const [type, value] of [
    ['boolean', 0], ['int', 1.5], ['int', 9007199254740992], ['uint', -1],
    ['double', Infinity], ['double', NaN], ['string', null], ['string', {}],
    ['string', []], ['string', '\0'], ['string', '😀'.repeat(4097)],
  ]) {
    it(`rejects invalid ${type} scalar`, () => {
      const s = snapshot();
      Object.assign(s.definition, { type, defaultValue: value });
      expect(evaluateSnapshotFlag(
        { ...selection, expectedType: type },
        context,
        s,
      )).to.deep.equal({ status: 'error', code: 'INVALID_CONFIGURATION' });
    });
  }
  it('distinguishes not-found/type mismatch from false and storage corruption', () => {
    expect(evaluateSnapshotFlag(selection, context, {
      name: selection.name,
      error: { status: 'error', code: 'FLAG_NOT_FOUND' },
    })).to.deep.equal({
      status: 'error',
      code: 'FLAG_NOT_FOUND',
    });
    expect(evaluateSnapshotFlag(
      { ...selection, expectedType: 'string' },
      context,
      snapshot(),
    )).to.deep.equal({
      status: 'error', code: 'TYPE_MISMATCH', expectedType: 'string', actualType: 'boolean',
    });
    expect(evaluateSnapshotFlag(selection, context, snapshot())).to.include({
      status: 'ok',
      value: false,
    });
  });
  it('never preflights missing lower groups before disabled, managed, or active choice', () => {
    for (const source of ['kill', 'brand', 'org', 'choice']) {
      const s = addRule(snapshot(), [inGroup]);
      if (source === 'kill') {
        s.definition.disabled = true;
      }
      if (source === 'brand') {
        s.slots.managedBrand = slot(false);
      }
      if (source === 'org') {
        s.slots.managedOrganization = slot(false);
      }
      if (source === 'choice') {
        s.definition.selfService = { scope: 'brand' };
        s.slots.selfService = slot(false);
      }
      const r = evaluateSnapshotFlag(selection, context, s);
      expect(r).to.include({ status: 'ok', value: false });
      expect(r.evaluationRevision).not.to.have.property('groups');
    }
    expect(evaluateSnapshotFlag(selection, context, addRule(
      snapshot(),
      [inGroup],
    ))).to.deep.equal({ status: 'error', code: 'GROUP_UNAVAILABLE' });
  });
  it('does not mistake malformed group DTOs for the valid missing-observation sentinel', () => {
    const s = addRule(snapshot(), [inGroup]);
    s.definition.disabled = true;
    s.groups = [{ ...group(), membershipVersion: 1 }];
    expect(evaluateSnapshotFlag(selection, context, s)).to.deep.equal({
      status: 'error',
      code: 'INVALID_CONFIGURATION',
    });
  });
  for (const reason of ['DEFAULT', 'RULE']) {
    it(`keeps no-organization ${reason} governing time unchanged by self-service policy`, () => {
      const before = snapshot();
      before.definition.selfService = { scope: 'organization' };
      if (reason === 'RULE') {
        addRule(before, [{ op: 'eq', attribute: 'tier', value: 'pilot' }]);
      }
      const targeting = reason === 'RULE' ? { tier: 'pilot' } : {};
      const value = reason === 'RULE';
      expect(evaluateSnapshotFlag(selection, targeting, before)).to.include({
        status: 'ok', value, reason, governingChangedAt: TIME,
      });
      const after = structuredClone(before);
      after.definition.selfService.scope = 'brand';
      after.definition.evaluationVersion = '2';
      after.definition.sourceChangedAt.selfService = LATER;
      expect(evaluateSnapshotFlag(selection, targeting, after)).to.include({
        status: 'ok', value, reason, governingChangedAt: TIME,
      });
    });
  }
  it('advances governing time when organization choice becomes brand-inactive', () => {
    const targeting = { organizationId: ORG };
    const before = snapshot();
    before.definition.selfService = { scope: 'organization' };
    before.slots.selfService = slot(true);
    expect(evaluateSnapshotFlag(selection, targeting, before)).to.include({
      status: 'ok', value: true, reason: 'SELF_SERVICE', governingChangedAt: TIME,
    });
    const after = structuredClone(before);
    after.definition.selfService.scope = 'brand';
    after.definition.evaluationVersion = '2';
    after.definition.sourceChangedAt.selfService = LATER;
    after.slots = { managedOrganization: before.slots.managedOrganization };
    expect(evaluateSnapshotFlag(selection, targeting, after)).to.include({
      status: 'ok', value: false, reason: 'DEFAULT', governingChangedAt: LATER,
    });
  });
  it('preserves winning source timestamp precision and compares instants, not spellings', () => {
    const s = addRule(snapshot(), [inGroup]);
    s.groups = [{ ...group(), changedAt: '2026-01-01T01:00:00.123457+01:00' }];
    expect(evaluateSnapshotFlag(selection, context, s)).to.include({
      governingChangedAt: '2026-01-01T01:00:00.123457+01:00',
      ruleId: 'pilot',
    });
    s.slots.managedOrganization = slot(false, '2', LATER);
    expect(evaluateSnapshotFlag(selection, context, s)).to.include({
      governingChangedAt: LATER,
      governingScope: 'organization',
      reason: 'MANAGED_ORGANIZATION',
    });
  });
  it('preserves valid prototype-looking rule IDs and their source timestamps as data', () => {
    const s = snapshot();
    s.definition.rules = [{
      id: '__proto__',
      conditions: [{
        op: 'eq',
        attribute: 'tier',
        value: 'pilot',
      }],
      value: true,
    }];
    s.definition.sourceChangedAt.rules = Object.fromEntries([['__proto__', TIME]]);
    expect(evaluateSnapshotFlag(
      selection,
      { ...context, tier: 'pilot' },
      s,
    )).to.include({ status: 'ok', value: true, ruleId: '__proto__' });
  });
  it('uses only supplied site/brand attributes and supports prototype-looking names', () => {
    const s = addRule(snapshot(), [{ op: 'eq', attribute: 'brandId', value: BRAND }]);
    s.slots = { managedOrganization: unset() };
    expect(evaluateSnapshotFlag(
      selection,
      { organizationId: ORG },
      s,
    )).to.include({ reason: 'DEFAULT' });
    for (const name of ['__proto__', 'constructor', 'toString', 'llmo.evaluate']) {
      s.name = name;
      s.definition.name = name;
      expect(evaluateSnapshotFlag(
        { name, expectedType: 'boolean' },
        { organizationId: ORG },
        s,
      )).to.include({ status: 'ok' });
    }
  });
});
