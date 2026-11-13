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
  toPromptDeletionEventsPage, toDeletedPromptsPage,
} from '../../../src/support/serenity/prompt-deletion-detail-dto.js';

const BRAND = 'd1111111-1111-4111-b111-111111111111';
const ASOF = '2026-11-01T00:00:00Z';

function eventRow(overrides = {}) {
  return {
    event_id: '0199a000-0000-7000-8000-000000000001',
    deleted_at: '2026-10-20T14:03:11.482931Z',
    deletion_type: 'prompt',
    prompt_count: 1,
    semrush_prompt_id: 'prompt-1',
    geo_target_id: 2840,
    language_code: 'en',
    caller_id: 'caller-1',
    removal_reason: 'OFF_FOCUS',
    removal_note: 'No longer relevant',
    prompt_text: null,
    ...overrides,
  };
}

describe('prompt-deletion-detail-dto', () => {
  describe('toPromptDeletionEventsPage', () => {
    const query = {
      brandId: BRAND, deletionType: undefined, from: undefined, to: undefined, asOf: ASOF, limit: 2,
    };

    it('maps the approved wire fields and nothing else', () => {
      const page = toPromptDeletionEventsPage([eventRow()], query);

      expect(page.data).to.deep.equal([{
        deletedAt: '2026-10-20T14:03:11.482931Z',
        deletionType: 'prompt',
        reason: 'OFF_FOCUS',
        note: 'No longer relevant',
        promptCount: 1,
        market: { geoTargetId: 2840, languageCode: 'en' },
        deletedBy: { callerId: 'caller-1' },
      }]);
    });

    it('never includes event_id, semrush_prompt_id or prompt_text', () => {
      const page = toPromptDeletionEventsPage([eventRow({ prompt_text: 'should never leak' })], query);
      const json = JSON.stringify(page);
      expect(json).to.not.include('should never leak');
      expect(page.data[0]).to.not.have.any.keys('eventId', 'promptId', 'promptText', 'event_id', 'semrush_prompt_id');
    });

    it('nulls reason/note/callerId independently when absent', () => {
      const page = toPromptDeletionEventsPage([eventRow({
        removal_reason: null, removal_note: null, caller_id: null,
      })], query);
      expect(page.data[0].reason).to.equal(null);
      expect(page.data[0].note).to.equal(null);
      expect(page.data[0].deletedBy).to.deep.equal({ callerId: null });
    });

    it('market is null only when both geoTargetId and languageCode are absent', () => {
      const bothAbsentRow = eventRow({ geo_target_id: null, language_code: null });
      const bothAbsent = toPromptDeletionEventsPage([bothAbsentRow], query);
      expect(bothAbsent.data[0].market).to.equal(null);

      const onlyGeoRow = eventRow({ geo_target_id: 2840, language_code: null });
      const onlyGeo = toPromptDeletionEventsPage([onlyGeoRow], query);
      expect(onlyGeo.data[0].market).to.deep.equal({ geoTargetId: 2840, languageCode: null });

      const onlyLanguageRow = eventRow({ geo_target_id: null, language_code: 'en' });
      const onlyLanguage = toPromptDeletionEventsPage([onlyLanguageRow], query);
      expect(onlyLanguage.data[0].market).to.deep.equal({ geoTargetId: null, languageCode: 'en' });
    });

    it('discards the sentinel row and sets nextCursor when more rows exist', () => {
      const rows = [
        eventRow({ event_id: 'id-1', deleted_at: '2026-10-20T14:03:11.000000Z' }),
        eventRow({ event_id: 'id-2', deleted_at: '2026-10-19T00:00:00.000000Z' }),
        eventRow({ event_id: 'sentinel', deleted_at: '2026-10-18T00:00:00.000000Z' }),
      ];

      const page = toPromptDeletionEventsPage(rows, query);

      expect(page.data).to.have.lengthOf(2);
      expect(page.data.map((r) => r.deletedAt)).to.deep.equal([
        '2026-10-20T14:03:11.000000Z', '2026-10-19T00:00:00.000000Z',
      ]);
      expect(page.pagination.nextCursor).to.be.a('string');
    });

    it('returns null nextCursor on the final page (rows.length === limit)', () => {
      const rows = [eventRow({ event_id: 'id-1' }), eventRow({ event_id: 'id-2' })];
      const page = toPromptDeletionEventsPage(rows, query);
      expect(page.pagination.nextCursor).to.equal(null);
    });

    it('returns null nextCursor and empty data on an empty page', () => {
      const page = toPromptDeletionEventsPage([], query);
      expect(page.data).to.deep.equal([]);
      expect(page.pagination.nextCursor).to.equal(null);
    });

    it('builds the next cursor from the last RETAINED row, not the discarded sentinel', () => {
      const rows = [
        eventRow({ event_id: 'id-1', deleted_at: '2026-10-20T00:00:00.000000Z' }),
        eventRow({ event_id: 'id-2', deleted_at: '2026-10-19T00:00:00.000000Z' }),
        eventRow({ event_id: 'sentinel-id', deleted_at: '2026-10-18T00:00:00.000000Z' }),
      ];
      const page = toPromptDeletionEventsPage(rows, query);
      const decoded = JSON.parse(Buffer.from(page.pagination.nextCursor, 'base64url').toString('utf8'));
      expect(decoded.beforeId).to.equal('id-2');
      expect(decoded.beforeDeletedAt).to.equal('2026-10-19T00:00:00.000000Z');
    });

    it('raw deleted_at string survives without JS Date conversion (microsecond precision)', () => {
      const page = toPromptDeletionEventsPage([eventRow({ deleted_at: '2026-10-20T14:03:11.482931Z' })], query);
      expect(page.data[0].deletedAt).to.equal('2026-10-20T14:03:11.482931Z');
    });
  });

  describe('toDeletedPromptsPage', () => {
    const query = {
      brandId: BRAND, from: undefined, to: undefined, asOf: ASOF, limit: 2,
    };

    function promptRow(overrides = {}) {
      return eventRow({
        removal_reason: null,
        removal_note: null,
        caller_id: null,
        prompt_text: 'What is the best photo editing software for portraits?',
        ...overrides,
      });
    }

    it('maps the approved wire fields, fixing deletionType to the literal "prompt"', () => {
      const page = toDeletedPromptsPage([promptRow({ deletion_type: 'prompt' })], query);

      expect(page.data).to.deep.equal([{
        deletedAt: '2026-10-20T14:03:11.482931Z',
        deletionType: 'prompt',
        reason: null,
        note: null,
        promptId: 'prompt-1',
        promptText: 'What is the best photo editing software for portraits?',
        market: { geoTargetId: 2840, languageCode: 'en' },
        deletedBy: { callerId: null },
      }]);
    });

    it('retains text even when reason/note/caller are all absent', () => {
      const page = toDeletedPromptsPage([promptRow()], query);
      expect(page.data[0].promptText).to.equal('What is the best photo editing software for portraits?');
      expect(page.data[0].reason).to.equal(null);
      expect(page.data[0].note).to.equal(null);
      expect(page.data[0].deletedBy).to.deep.equal({ callerId: null });
    });

    it('preserves a known removal reason, note and caller id', () => {
      const page = toDeletedPromptsPage([promptRow({
        removal_reason: 'REDUNDANT', removal_note: 'Duplicate of another prompt', caller_id: 'caller-9',
      })], query);
      expect(page.data[0].reason).to.equal('REDUNDANT');
      expect(page.data[0].note).to.equal('Duplicate of another prompt');
      expect(page.data[0].deletedBy).to.deep.equal({ callerId: 'caller-9' });
    });

    it('discards the sentinel row and emits a nextCursor scoped to kind "prompts"', () => {
      const rows = [
        promptRow({ event_id: 'id-1', deleted_at: '2026-10-20T00:00:00.000000Z' }),
        promptRow({ event_id: 'id-2', deleted_at: '2026-10-19T00:00:00.000000Z' }),
        promptRow({ event_id: 'sentinel', deleted_at: '2026-10-18T00:00:00.000000Z' }),
      ];

      const page = toDeletedPromptsPage(rows, query);

      expect(page.data).to.have.lengthOf(2);
      const decoded = JSON.parse(Buffer.from(page.pagination.nextCursor, 'base64url').toString('utf8'));
      expect(decoded.kind).to.equal('prompts');
      expect(decoded.deletionType).to.equal('prompt');
      expect(decoded.beforeId).to.equal('id-2');
    });

    it('returns null nextCursor and empty data on an empty page', () => {
      const page = toDeletedPromptsPage([], query);
      expect(page.data).to.deep.equal([]);
      expect(page.pagination.nextCursor).to.equal(null);
    });
  });
});
