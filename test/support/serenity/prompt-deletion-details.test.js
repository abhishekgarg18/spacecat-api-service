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
  buildPromptDeletionDetails,
  promptDeletionDetailKey,
} from '../../../src/support/serenity/prompt-deletion-details.js';

describe('buildPromptDeletionDetails', () => {
  const target = (overrides = {}) => ({
    semrushPromptId: 'p1',
    geoTargetId: 2840,
    languageCode: 'en',
    ...overrides,
  });

  it('attaches text and reason/note together when all are present', () => {
    const [result] = buildPromptDeletionDetails(
      [target({ text: 'why is the sky blue' })],
      { reason: 'INACCURATE', note: 'wrong market' },
    );
    expect(result.detail).to.deep.equal({
      prompt_text: 'why is the sky blue',
      prompt_text_source: 'request',
      removal_reason: 'INACCURATE',
      removal_note: 'wrong market',
    });
  });

  it('attaches text only when no reason/note was supplied', () => {
    const [result] = buildPromptDeletionDetails(
      [target({ text: 'some prompt' })],
      {},
    );
    expect(result.detail).to.deep.equal({
      prompt_text: 'some prompt',
      prompt_text_source: 'request',
    });
  });

  it('attaches reason only when no text or note was supplied', () => {
    const [result] = buildPromptDeletionDetails(
      [target()],
      { reason: 'OTHER' },
    );
    expect(result.detail).to.deep.equal({ removal_reason: 'OTHER' });
  });

  it('attaches note only when no text or reason was supplied', () => {
    const [result] = buildPromptDeletionDetails(
      [target()],
      { note: 'just a note' },
    );
    expect(result.detail).to.deep.equal({ removal_note: 'just a note' });
  });

  it('omits detail entirely when text, reason and note are all absent', () => {
    const [result] = buildPromptDeletionDetails([target()], {});
    expect(result).to.not.have.property('detail');
  });

  it('omits detail when called with no options object at all', () => {
    const [result] = buildPromptDeletionDetails([target({ text: '' })]);
    expect(result).to.not.have.property('detail');
  });

  it('ignores a blank text string as if text were absent', () => {
    const [result] = buildPromptDeletionDetails([target({ text: '' })], { reason: 'OTHER' });
    expect(result.detail).to.deep.equal({ removal_reason: 'OTHER' });
  });

  it('applies the SAME request-level reason/note to every target, independent of per-target text', () => {
    const results = buildPromptDeletionDetails(
      [
        target({ semrushPromptId: 'p1', text: 'first prompt text' }),
        target({ semrushPromptId: 'p2' }),
      ],
      { reason: 'EXPIRED', note: 'batch note' },
    );
    expect(results[0].detail).to.deep.equal({
      prompt_text: 'first prompt text',
      prompt_text_source: 'request',
      removal_reason: 'EXPIRED',
      removal_note: 'batch note',
    });
    expect(results[1].detail).to.deep.equal({
      removal_reason: 'EXPIRED',
      removal_note: 'batch note',
    });
  });

  it('preserves the identity key fields on every returned entry, detail or not', () => {
    const [result] = buildPromptDeletionDetails(
      [target({ semrushPromptId: 'p9', geoTargetId: 1, languageCode: 'fr' })],
      {},
    );
    expect(result).to.deep.equal({
      semrushPromptId: 'p9',
      geoTargetId: 1,
      languageCode: 'fr',
    });
  });

  it('scrubs secret-shaped text and notes without mutating the request', () => {
    const secret = `AKIA${'A'.repeat(16)}`;
    const input = target({ text: `prompt with ${secret}` });
    const [result] = buildPromptDeletionDetails([input], { note: 'contact user@adobe.com' });
    expect(result.detail.prompt_text).to.equal('prompt with [[REDACTED:aws_access_key]]');
    expect(result.detail.removal_note).to.equal('contact [[REDACTED:adobe_email]]');
    expect(input.text).to.equal(`prompt with ${secret}`);
  });

  it('scrubs the complete note before applying its 500-character cap', () => {
    const prefix = `${'x'.repeat(490)} `;
    const [result] = buildPromptDeletionDetails([target()], {
      note: `${prefix}AKIA${'A'.repeat(16)}`,
    });
    expect(result.detail.removal_note).to.equal(`${prefix}[[REDACTED:aws_access_key]]`.slice(0, 500));
    expect(result.detail.removal_note).to.not.include('AKIA');
  });

  [null, 42, true, {}, ['note']].forEach((note) => {
    it(`ignores a non-string note: ${JSON.stringify(note)}`, () => {
      const [result] = buildPromptDeletionDetails([target()], { reason: 'OTHER', note });
      expect(result.detail).to.deep.equal({ removal_reason: 'OTHER' });
    });
  });

  it('returns an empty array for an empty input array', () => {
    expect(buildPromptDeletionDetails([], { reason: 'OTHER', note: 'x' })).to.deep.equal([]);
  });
});

describe('promptDeletionDetailKey', () => {
  it('joins semrushPromptId, geoTargetId and languageCode with a pipe', () => {
    expect(promptDeletionDetailKey({
      semrushPromptId: 'abc', geoTargetId: 2840, languageCode: 'en',
    })).to.equal('abc|2840|en');
  });

  it('matches the key buildPromptDeletionDetails entries can be joined on', () => {
    const [result] = buildPromptDeletionDetails(
      [{
        semrushPromptId: 'xyz', geoTargetId: 100, languageCode: 'de', text: 't',
      }],
      {},
    );
    expect(promptDeletionDetailKey(result)).to.equal('xyz|100|de');
  });
});
