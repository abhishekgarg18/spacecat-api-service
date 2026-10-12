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
import { sanitizeEmailDisplayName } from '../../src/utils/email-name.js';

describe('sanitizeEmailDisplayName', () => {
  it('preserves a normal display name', () => {
    expect(sanitizeEmailDisplayName('Peter El Hachem')).to.equal('Peter El Hachem');
  });

  it('normalizes Unicode and whitespace', () => {
    expect(sanitizeEmailDisplayName(' Rene\u0301\t O\u2019Neill\r\n '))
      .to.equal('Ren\u00e9 O\u2019Neill');
  });

  it('strips control, invisible, and bidi formatting characters', () => {
    expect(sanitizeEmailDisplayName('Pe\0ter\u200b\u202e\u2066\u061c'))
      .to.equal('Peter');
  });

  it('preserves international letters', () => {
    expect(sanitizeEmailDisplayName('\u738b \u5c0f\u660e')).to.equal('\u738b \u5c0f\u660e');
  });

  it('accepts exactly 100 Unicode code points', () => {
    expect(sanitizeEmailDisplayName('\u{10400}'.repeat(100))).to.equal('\u{10400}'.repeat(100));
  });

  it('rejects overlong names rather than truncating them', () => {
    expect(sanitizeEmailDisplayName('A'.repeat(101))).to.equal(null);
  });

  it('rejects missing or unusable names without choosing a role-specific fallback', () => {
    [undefined, null, 42, {}, [], '', ' ', '\u200b\u202e'].forEach((name) => {
      expect(sanitizeEmailDisplayName(name)).to.equal(null);
    });
  });

  it('rejects domains, URLs, email addresses, and IP addresses', () => {
    [
      're-verify at attacker.example',
      'https://attacker.example',
      'manager@attacker.example',
      '127.0.0.1',
    ].forEach((name) => {
      expect(sanitizeEmailDisplayName(name)).to.equal(null);
    });
  });

  it('detects hidden-character and internationalized domain variants', () => {
    [
      'att\u200backer.example',
      'attacker.e\u034fxample',
      'attacker.e\ufe0fxample',
      'attacker\u3002example',
      '\u4f8b\u5b50.\u516c\u53f8',
    ].forEach((name) => {
      expect(sanitizeEmailDisplayName(name)).to.equal(null);
    });
  });

  it('leaves template HTML escaping to the caller', () => {
    expect(sanitizeEmailDisplayName('<b>Peter</b>')).to.equal('<b>Peter</b>');
  });
});
