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
import { evaluateRules } from '../../../src/feature-flag-service/evaluation/rules.js';
import {
  context, GROUP, inGroup, group,
} from './helpers.js';

describe('ordered literal and static-group rules', () => {
  it('AND short-circuits, order wins, and absent attributes do not infer values', () => {
    const observations = new Map();
    const rules = [
      {
        id: 'missing',
        conditions: [{
          op: 'eq',
          attribute: 'tier',
          value: 'pilot',
        }, inGroup],
        value: false,
      },
      {
        id: 'first',
        conditions: [{
          op: 'in',
          attribute: 'applicationEnvironment',
          values: ['Demo', 'demo'],
        }],
        value: true,
      },
      { id: 'later', conditions: [inGroup], value: false },
    ];
    const r = evaluateRules(
      rules,
      { ...context, applicationEnvironment: 'demo' },
      new Map(),
      observations,
    );
    expect(r.rule.id).to.equal('first');
    expect(observations.size).to.equal(0);
  });
  it(
    'includes negative group fallthrough, dedupes repeated observations, and stops after match',
    () => {
      const organizationId = 'aaaaaaaa-abcd-4abc-8abc-abcdefabcdef';
      expect(organizationId.toUpperCase()).not.to.equal(organizationId);
      const observations = new Map();
      const negative = group(false, '9007199254740993');
      const r = evaluateRules([
        { id: 'no', conditions: [inGroup], value: false },
        { id: 'again', conditions: [inGroup], value: false },
        {
          id: 'yes',
          conditions: [{
            op: 'eq',
            attribute: 'organizationId',
            value: organizationId.toUpperCase(),
          }],
          value: true,
        },
      ], { ...context, organizationId }, new Map([[GROUP, negative]]), observations);
      expect(r.rule.id).to.equal('yes');
      expect([...observations.values()]).to.deep.equal([negative]);
    },
  );
  it('does not observe brand membership without a supplied brand', () => {
    const observations = new Map();
    const r = evaluateRules([{
      id: 'brand',
      conditions: [inGroup],
      value: true,
    }], { organizationId: context.organizationId }, new Map([[GROUP,
      group()]]), observations);
    expect(r.rule).to.equal(undefined);
    expect(observations.size).to.equal(0);
  });
  it('reports a reached unavailable group rather than nonmembership', () => {
    expect(() => evaluateRules([{
      id: 'missing',
      conditions: [inGroup],
      value: true,
    }], context, new Map(), new Map())).to.throw('GROUP_UNAVAILABLE');
  });
});
