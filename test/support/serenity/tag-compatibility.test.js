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
  classifyTagCompatibility,
  hasSameTagMatchKey,
  isEquivalentTagName,
  isMutableTagTarget,
  tagNameMatchKey,
} from '../../../src/support/serenity/tag-compatibility.js';

describe('tag compatibility classification', () => {
  it('marks duplicate sibling paths read-only consistently', () => {
    const items = classifyTagCompatibility([
      {
        id: 'one',
        name: 'Leaf',
        fullPath: [{ id: 'tag', name: 'tag' }, { id: 'family', name: 'Family' }, { id: 'one', name: 'Leaf' }],
      },
      {
        id: 'two',
        name: 'Leaf',
        fullPath: [{ id: 'tag', name: 'tag' }, { id: 'family', name: 'Family' }, { id: 'two', name: 'Leaf' }],
      },
    ]);
    expect(items.map((item) => item.compatibility))
      .to.deep.equal([
        { state: 'readOnly', reason: 'ambiguousPath' },
        { state: 'readOnly', reason: 'ambiguousPath' },
      ]);
  });

  it('marks a case-variant plain-tag root read-only', () => {
    const [item] = classifyTagCompatibility([{
      id: 'root',
      name: 'Tag',
      fullPath: [{ id: 'root', name: 'Tag' }],
    }]);

    expect(item.compatibility).to.deep.equal({
      state: 'readOnly',
      reason: 'caseVariantRoot',
    });
  });

  it('marks separator-bearing names read-only', () => {
    const [item] = classifyTagCompatibility([{
      id: 'bad',
      name: 'Campaign__Q1',
      fullPath: [
        { id: 'root', name: 'tag' },
        { id: 'bad', name: 'Campaign__Q1' },
      ],
    }]);

    expect(item.compatibility).to.deep.equal({
      state: 'readOnly',
      reason: 'separatorInName',
    });
  });

  it('keeps deeply nested plain tags canonical', () => {
    const [item] = classifyTagCompatibility([{
      id: 'deep',
      name: 'Too Deep',
      fullPath: [
        { id: 'root', name: 'tag' },
        { id: 'family', name: 'Family' },
        { id: 'leaf', name: 'Leaf' },
        { id: 'deep', name: 'Too Deep' },
      ],
    }]);

    expect(item.compatibility).to.deep.equal({ state: 'canonical', reason: null });
  });
});

describe('tag name equivalence (LLMO-8979)', () => {
  it('folds case and compatibility forms into one match key', () => {
    expect(tagNameMatchKey('Academic Research')).to.equal('academic research');
    expect(tagNameMatchKey('ﬁnance')).to.equal('finance');
  });

  it('treats a stored case variant as equivalent to the canonical name', () => {
    expect(isEquivalentTagName('Academic Research', 'Academic research')).to.equal(true);
    expect(isEquivalentTagName('  Academic   research ', 'Academic research')).to.equal(true);
    expect(isEquivalentTagName('Academic Studies', 'Academic research')).to.equal(false);
  });

  it('never matches a missing stored name against a real name', () => {
    expect(isEquivalentTagName(undefined, 'Academic research')).to.equal(false);
  });

  it('treats a stored compatibility form the classifier folds as equivalent', () => {
    expect(isEquivalentTagName('Plan ２０２４', 'Plan 2024')).to.equal(true);
  });

  it('matches only what the classifier folds for reuse', () => {
    expect(hasSameTagMatchKey('Academic Research', 'Academic research')).to.equal(true);
    expect(hasSameTagMatchKey('Plan ２０２４', 'Plan 2024')).to.equal(true);
    expect(hasSameTagMatchKey('Running:Shoes', 'Running Shoes')).to.equal(false);
    expect(hasSameTagMatchKey('Running__Shoes', 'Running Shoes')).to.equal(false);
    expect(hasSameTagMatchKey(undefined, 'Academic research')).to.equal(false);
  });

  it('classifies case-only sibling duplicates as ambiguous', () => {
    const items = classifyTagCompatibility([
      { id: 'upper', name: 'Academic Research', path: [{ id: 'tag', name: 'tag' }] },
      { id: 'lower', name: 'Academic research', path: [{ id: 'tag', name: 'tag' }] },
    ]);
    expect(items.map((item) => item.compatibility.reason))
      .to.deep.equal(['ambiguousPath', 'ambiguousPath']);
  });
});

describe('isMutableTagTarget (LLMO-8979)', () => {
  it('allows canonical and missing targets', () => {
    expect(isMutableTagTarget({ compatibility: { state: 'canonical', reason: null } }))
      .to.equal(true);
    expect(isMutableTagTarget(undefined)).to.equal(true);
  });

  it('allows an ambiguousPath target so a rename or delete can clear the conflict', () => {
    expect(isMutableTagTarget({ compatibility: { state: 'readOnly', reason: 'ambiguousPath' } }))
      .to.equal(true);
  });

  it('blocks every other read-only reason', () => {
    for (const reason of ['separatorInName', 'caseVariantRoot']) {
      expect(isMutableTagTarget({ compatibility: { state: 'readOnly', reason } }))
        .to.equal(false);
    }
  });
});
