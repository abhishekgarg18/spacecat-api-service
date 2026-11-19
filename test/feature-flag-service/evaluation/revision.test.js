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
import { buildRevision } from '../../../src/feature-flag-service/evaluation/revision.js';
import {
  snapshot, context, group, GROUP, unset,
} from './helpers.js';

describe('lossless context-local evaluation revisions', () => {
  it('preserves full bigint decimal versions and canonical sorted group identities', () => {
    const s = snapshot();
    s.definition.evaluationVersion = '9223372036854775807';
    s.slots.managedBrand = unset('9007199254740993');
    const other = { ...group(false, '9007199254740995'), groupId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
    const r = buildRevision(s, context, new Map([[other.groupId, other],
      [GROUP, group(false, '9007199254740994')]]));
    expect(r).to.deep.equal({
      definition: '9223372036854775807',
      managedOrganization: '0',
      managedBrand: '9007199254740993',
      groups: [{ groupId: GROUP, membershipVersion: '9007199254740994' },
        { groupId: other.groupId, membershipVersion: '9007199254740995' }],

    });
  });
  it('keeps permanent absence and excludes inactive choice/unobserved groups', () => {
    const s = snapshot();
    s.slots.managedOrganization = unset('4');
    s.slots.selfService = unset('999');
    s.groups = [group(true, '888')];
    expect(buildRevision(s, context, new Map())).to.deep.equal({
      definition: '1',
      managedOrganization: '4',
      managedBrand: '0',
    });
    s.definition.selfService = { scope: 'organization' };
    expect(buildRevision(s, context, new Map())).to.have.property('selfService', '999');
  });
});
