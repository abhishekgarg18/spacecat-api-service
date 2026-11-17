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

import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import chaiAsPromised from 'chai-as-promised';
import ExcelJS from 'exceljs';

import {
  patchSheetRow,
  patchSheetRows,
  appendSheetRow,
  publishToHlx,
  validateSheetRowPatch,
  parseSheetRowPatch,
  sharepointPathFor,
  publishPathFor,
  isSafePathSegment,
  isCreatableColumnName,
  cellValueAsString,
  MAX_UPDATES_PER_REQUEST,
  MAX_NEW_COLUMN_NAME_LENGTH,
} from '../../../src/controllers/llmo/llmo-sheet-write.js';

use(sinonChai);
use(chaiAsPromised);

const buildWorkbookBuffer = async (sheets) => {
  const workbook = new ExcelJS.Workbook();
  Object.entries(sheets).forEach(([name, { headers, rows }]) => {
    const worksheet = workbook.addWorksheet(name);
    worksheet.addRow(headers);
    rows.forEach((row) => worksheet.addRow(row));
  });
  return workbook.xlsx.writeBuffer();
};

const buildStubClient = ({ initialBuffer, exists = true }) => {
  const uploaded = { buffer: null };
  const document = {
    exists: sinon.stub().resolves(exists),
    getDocumentContent: sinon.stub().resolves(Buffer.from(initialBuffer)),
    uploadRawDocument: sinon.stub().callsFake(async (buf) => {
      uploaded.buffer = buf;
    }),
  };
  return {
    sharepointClient: {
      getDocument: sinon.stub().returns(document),
    },
    document,
    uploaded,
  };
};

let sandbox;
let log;

describe('llmo-sheet-write', () => {
  beforeEach(() => {
    sandbox = sinon.createSandbox();
    log = {
      info: sandbox.stub(),
      warn: sandbox.stub(),
      error: sandbox.stub(),
      debug: sandbox.stub(),
    };
  });

  afterEach(() => {
    // sandbox.restore() releases the per-test log fakes. sinon.restore() stays
    // for the ad hoc sinon.stub() calls the tests below make on the default
    // sandbox: those are built per test and are not the cross-file hazard, so
    // they are left as they are rather than migrated in this change.
    sandbox.restore();
    sinon.restore();
  });

  describe('sharepointPathFor / publishPathFor', () => {
    it('builds SharePoint and publish paths with sheetType', () => {
      expect(sharepointPathFor('customer-x', 'strategic-recommendations', 'strategic-recommendations-template'))
        .to.equal('/sites/elmo-ui-data/customer-x/strategic-recommendations/strategic-recommendations-template.xlsx');
      expect(publishPathFor('customer-x', 'strategic-recommendations', 'strategic-recommendations-template'))
        .to.equal('customer-x/strategic-recommendations/strategic-recommendations-template.json');
    });

    it('omits sheetType when null', () => {
      expect(sharepointPathFor('customer-x', null, 'questions'))
        .to.equal('/sites/elmo-ui-data/customer-x/questions.xlsx');
      expect(publishPathFor('customer-x', null, 'questions'))
        .to.equal('customer-x/questions.json');
    });
  });

  describe('validateSheetRowPatch', () => {
    it('accepts a well-formed payload', () => {
      expect(validateSheetRowPatch({
        sheet: 'Semrush',
        match: { topic_id: '1' },
        values: { deleted: 'true' },
      })).to.equal(null);
    });

    it('rejects non-object data', () => {
      expect(validateSheetRowPatch(null)).to.match(/must be an object/);
      expect(validateSheetRowPatch('foo')).to.match(/must be an object/);
    });

    it('rejects missing sheet', () => {
      expect(validateSheetRowPatch({ match: { a: '1' }, values: { b: '2' } }))
        .to.match(/sheet must be a non-empty string/);
    });

    it('rejects empty match', () => {
      expect(validateSheetRowPatch({ sheet: 'S', match: {}, values: { b: '2' } }))
        .to.match(/match must be a non-empty object/);
      expect(validateSheetRowPatch({ sheet: 'S', match: null, values: { b: '2' } }))
        .to.match(/match must be a non-empty object/);
    });

    it('rejects empty values', () => {
      expect(validateSheetRowPatch({ sheet: 'S', match: { a: '1' }, values: {} }))
        .to.match(/values must be a non-empty object/);
    });

    it('rejects non-string entries in match', () => {
      expect(validateSheetRowPatch({
        sheet: 'S', match: { topic_id: 123 }, values: { deleted: 'true' },
      })).to.match(/match\.topic_id must be a string/);
    });

    it('rejects non-string entries in values', () => {
      expect(validateSheetRowPatch({
        sheet: 'S', match: { topic_id: '1' }, values: { deleted: true },
      })).to.match(/values\.deleted must be a string/);
    });
  });

  describe('parseSheetRowPatch', () => {
    const okEntry = { sheet: 'S', match: { a: '1' }, values: { b: '2' } };

    it('normalises a single-row body to a 1-element updates array', () => {
      const r = parseSheetRowPatch(okEntry);
      expect(r.error).to.equal(undefined);
      expect(r.isBatch).to.equal(false);
      expect(r.updates).to.deep.equal([okEntry]);
    });

    it('accepts a batch body with multiple entries', () => {
      const r = parseSheetRowPatch({ updates: [okEntry, okEntry] });
      expect(r.error).to.equal(undefined);
      expect(r.isBatch).to.equal(true);
      expect(r.updates).to.have.lengthOf(2);
    });

    it('rejects an empty updates array', () => {
      const r = parseSheetRowPatch({ updates: [] });
      expect(r.error).to.match(/updates must be a non-empty array/);
    });

    it('rejects an updates array over the cap', () => {
      const big = Array.from({ length: MAX_UPDATES_PER_REQUEST + 1 }, () => okEntry);
      const r = parseSheetRowPatch({ updates: big });
      expect(r.error).to.match(/at most 100/);
    });

    it('rejects updates set to a non-array value', () => {
      expect(parseSheetRowPatch({ updates: 'not-an-array' }).error)
        .to.match(/updates must be an array/);
    });

    it('reports the index of an invalid entry in a batch', () => {
      const r = parseSheetRowPatch({
        updates: [okEntry, { sheet: 'S', match: {}, values: { x: 'y' } }],
      });
      expect(r.error).to.match(/updates\[1\]\.match must be a non-empty object/);
    });

    it('reports the index of a non-object entry in a batch', () => {
      const r = parseSheetRowPatch({ updates: [okEntry, null] });
      expect(r.error).to.match(/updates\[1\] must be an object/);
    });

    it('rejects non-object request body', () => {
      expect(parseSheetRowPatch('foo').error).to.match(/must be an object/);
    });
  });

  describe('cellValueAsString', () => {
    it('returns empty string for null and undefined', () => {
      expect(cellValueAsString(null)).to.equal('');
      expect(cellValueAsString(undefined)).to.equal('');
    });

    it('passes through plain strings and stringifies numbers/booleans', () => {
      expect(cellValueAsString('hello')).to.equal('hello');
      expect(cellValueAsString(42)).to.equal('42');
      expect(cellValueAsString(true)).to.equal('true');
    });

    it('joins rich-text runs', () => {
      expect(cellValueAsString({
        richText: [{ text: 'first ' }, { text: 'prompt' }],
      })).to.equal('first prompt');
      // Handles missing/falsy run entries.
      expect(cellValueAsString({
        richText: [null, { text: 'a' }, {}, { text: 'b' }],
      })).to.equal('ab');
    });

    it('uses the formula result, or empty when the result is null/undefined', () => {
      expect(cellValueAsString({ formula: 'A1', result: 'computed' })).to.equal('computed');
      expect(cellValueAsString({ formula: 'A1', result: 42 })).to.equal('42');
      expect(cellValueAsString({ formula: 'A1', result: null })).to.equal('');
      expect(cellValueAsString({ formula: 'A1' })).to.equal('');
    });

    it('extracts the text field from hyperlink-like objects', () => {
      expect(cellValueAsString({ text: 'click me', hyperlink: 'https://example.com' }))
        .to.equal('click me');
    });

    it('falls back to String() for unknown object shapes', () => {
      expect(cellValueAsString({ unknown: 'shape' })).to.equal('[object Object]');
    });
  });

  describe('Unicode row matching', () => {
    const sheet = 'shared-Semrush';
    const telugu = 'తెలుగు టీవీ సీరియళ్లు ఆన్లైన్లో ఎక్కడ చూడాలి?';
    const teluguWithNonJoiners = 'తెలుగు టీవీ సీరియళ్లు ఆన్\u200Cలైన్\u200Cలో ఎక్కడ చూడాలి?';
    let document;
    let sharepointClient;
    let fetchStub;

    beforeEach(() => {
      document = {
        exists: sandbox.stub().resolves(true),
        getDocumentContent: sandbox.stub(),
        uploadRawDocument: sandbox.stub().resolves(),
      };
      sharepointClient = { getDocument: sandbox.stub().returns(document) };
      fetchStub = sandbox.stub().resolves({ ok: true, status: 200 });
    });

    const patch = async (rows, updates) => {
      const buffer = await buildWorkbookBuffer({
        [sheet]: { headers: ['topic_id', 'prompt', 'deleted'], rows },
      });
      document.getDocumentContent.resolves(Buffer.from(buffer));
      return patchSheetRows(
        { sharepointPath: '/test.xlsx', publishPath: 'test.json', updates },
        { env: {}, log },
        { sharepointClient, fetch: fetchStub, adminKey: 'test-key' },
      );
    };

    const update = (prompt, topicId = 'topic-1') => ({
      sheet,
      match: { topic_id: topicId, prompt },
      values: { deleted: 'ignored' },
    });

    [
      ['Telugu with missing ZWNJs', teluguWithNonJoiners, telugu],
      ['Telugu with added ZWNJs', telugu, teluguWithNonJoiners],
      ['decomposed accents', 'Caf\u00E9?', 'Cafe\u0301?'],
      ['combined ZWNJ and composition differences', 'Cafe\u200C\u0301?', 'Caf\u00E9?'],
      ['decomposed Hangul', '\uAC00?', '\u1100\u1161?'],
      ['other scripts and emoji', '中文 العربية हिन्दी 👩‍💻 👍🏽', '中文 العربية हिन्दी 👩‍💻 👍🏽'],
      ['rich text', { richText: [{ text: 'Cafe\u0301?' }] }, 'Caf\u00E9?'],
      ['formula results', { formula: '"Cafe"', result: 'Cafe\u0301?' }, 'Caf\u00E9?'],
    ].forEach(([label, stored, requested]) => {
      it(`matches ${label} without changing stored prompt text or other topics`, async () => {
        const { results } = await patch([
          ['topic-2', stored, ''],
          ['topic-1', stored, ''],
        ], [update(requested)]);

        expect(results[0].rowNumber).to.equal(3);
        expect(sharepointClient.getDocument).to.have.been.calledOnceWithExactly('/test.xlsx');
        expect(document.getDocumentContent).to.have.been.calledOnce;
        expect(document.uploadRawDocument).to.have.been.calledOnce;
        expect(fetchStub).to.have.been.calledTwice;
        const uploaded = new ExcelJS.Workbook();
        await uploaded.xlsx.load(document.uploadRawDocument.firstCall.args[0]);
        const worksheet = uploaded.getWorksheet(sheet);
        expect(cellValueAsString(worksheet.getRow(2).getCell(3).value)).to.equal('');
        expect(worksheet.getRow(3).getCell(3).value).to.equal('ignored');
        expect(cellValueAsString(worksheet.getRow(3).getCell(2).value))
          .to.equal(cellValueAsString(stored));
      });
    });

    it('logs one prompt-free marker for a topic-scoped Telugu fallback', async () => {
      const result = await patch([['topic-1', teluguWithNonJoiners, '']], [update(telugu)]);

      expect(result).to.deep.equal({
        results: [{ sheet, rowNumber: 2, updated: { deleted: 'ignored' } }],
      });
      expect(log.info.args.filter(([message]) => message.includes('fallback-match')))
        .to.deep.equal([[
          'LLMO_SHEET_WRITE: fallback-match sheet="shared-Semrush" rowNumber=2 mode=nfc+zwnj',
        ]]);
      log.info.args.forEach(([message]) => {
        expect(message).to.not.include(telugu);
        expect(message).to.not.include(teluguWithNonJoiners);
      });
    });

    it('prefers an exact row even when several other prompts match the fallback', async () => {
      const normalizeSpy = sandbox.spy(String.prototype, 'normalize');
      const { results } = await patch([
        ['topic-1', teluguWithNonJoiners, ''],
        ['topic-1', telugu, ''],
        ['topic-1', teluguWithNonJoiners, ''],
      ], [update(telugu)]);
      expect(results[0].rowNumber).to.equal(3);
      expect(normalizeSpy).to.not.have.been.called;
      expect(log.info.args.filter(([message]) => message.includes('fallback-match'))).to.be.empty;
    });

    it('normalizes the expected prompt once and excludes other topics before normalization', async () => {
      const stored = 'Cafe\u0301?';
      const requested = 'Caf\u00E9?';
      const normalizeSpy = sandbox.spy(String.prototype, 'normalize');
      const entry = update(requested);
      entry.match = { prompt: requested, topic_id: 'topic-1' };

      const { results } = await patch([
        ['topic-2', 'unrelated prompt', ''],
        ['topic-3', 'another unrelated prompt', ''],
        ['topic-1', stored, ''],
      ], [entry]);

      expect(results[0].rowNumber).to.equal(4);
      expect(normalizeSpy.getCalls().map((call) => String(call.thisValue)))
        .to.deep.equal([requested, stored]);
      expect(document.uploadRawDocument).to.have.been.calledOnce;
    });

    it('allows canonical equivalence without a topic identifier', async () => {
      const entry = update('Cafe\u0301?');
      delete entry.match.topic_id;
      const { results } = await patch([['topic-1', 'Caf\u00E9?', '']], [entry]);
      expect(results[0].rowNumber).to.equal(2);
      expect(document.uploadRawDocument).to.have.been.calledOnce;
      expect(log.info).to.have.been.calledWithExactly(
        'LLMO_SHEET_WRITE: fallback-match sheet="shared-Semrush" rowNumber=2 mode=nfc',
      );
    });

    [
      ['different scripts', '中文', '日本語'],
      ['accents', 'café', 'cafe'],
      ['Indic combining marks', 'की', 'कि'],
      ['emoji joiners', '👩‍💻', '👩💻'],
      ['emoji skin tones', '👍🏽', '👍'],
      ['variation selectors', '\u2764\uFE0F', '\u2764'],
      ['compatibility characters', 'Ａ', 'A'],
      ['zero-width spaces', 'a\u200Bb', 'ab'],
      ['direction marks', 'a\u200Fb', 'ab'],
      ['case', 'Prompt', 'prompt'],
      ['spacing', 'a  b', 'a b'],
      ['punctuation', 'prompt?', 'prompt'],
    ].forEach(([label, stored, requested]) => {
      it(`does not fold distinct ${label}`, async () => {
        await expect(patch([['topic-1', stored, '']], [update(requested)]))
          .to.be.rejected.and.eventually.have.property('statusCode', 404);
        expect(document.uploadRawDocument).to.not.have.been.called;
        expect(fetchStub).to.not.have.been.called;
      });
    });

    [
      ['topic\u200C1', 'topic1'],
      ['caf\u00E9', 'cafe\u0301'],
      ['topic-2', 'topic-1'],
    ].forEach(([storedId, requestedId]) => {
      it(`keeps topic identifiers exact: ${JSON.stringify(storedId)}`, async () => {
        await expect(patch(
          [[storedId, teluguWithNonJoiners, '']],
          [update(telugu, requestedId)],
        )).to.be.rejected.and.eventually.have.property('statusCode', 404);
        expect(document.uploadRawDocument).to.not.have.been.called;
        expect(fetchStub).to.not.have.been.called;
      });
    });

    [undefined, '', ' '].forEach((topicId) => {
      it(`does not ignore ZWNJ without a non-blank topic scope: ${JSON.stringify(topicId)}`, async () => {
        const entry = update(telugu);
        if (topicId === undefined) {
          delete entry.match.topic_id;
        } else {
          entry.match.topic_id = topicId;
        }
        await expect(patch([[topicId ?? '', teluguWithNonJoiners, '']], [entry]))
          .to.be.rejected.and.eventually.have.property('statusCode', 404);
        expect(document.uploadRawDocument).to.not.have.been.called;
        expect(fetchStub).to.not.have.been.called;
      });
    });

    [
      ['ZWNJ', teluguWithNonJoiners, teluguWithNonJoiners.replace('\u200C', ''), telugu],
      ['canonical Unicode', '\u1EA1\u0301', '\u00E1\u0323', 'a\u0301\u0323'],
    ].forEach(([label, stored, otherStored, requested]) => {
      it(`rejects ambiguous ${label} fallback matches without uploading earlier batch edits`, async () => {
        await expect(patch([
          ['topic-1', 'first prompt', ''],
          ['topic-1', otherStored, ''],
          ['topic-1', stored, ''],
        ], [update('first prompt'), update(requested)]))
          .to.be.rejectedWith(/updates\[1\]: Match criteria are ambiguous/)
          .and.eventually.have.property('statusCode', 409);
        expect(document.uploadRawDocument).to.not.have.been.called;
        expect(fetchStub).to.not.have.been.called;
      });
    });

    it('does not upload a normalized match when a later batch entry has no match', async () => {
      await expect(patch(
        [['topic-1', teluguWithNonJoiners, '']],
        [update(telugu), update('missing prompt')],
      )).to.be.rejectedWith(/updates\[1\]: No row/)
        .and.eventually.have.property('statusCode', 404);
      expect(document.uploadRawDocument).to.not.have.been.called;
      expect(fetchStub).to.not.have.been.called;
    });
  });

  describe('isSafePathSegment', () => {
    it('accepts alphanumerics, hyphen, and underscore', () => {
      expect(isSafePathSegment('strategic-recommendations-template')).to.equal(true);
      expect(isSafePathSegment('questions')).to.equal(true);
      expect(isSafePathSegment('snake_case_99')).to.equal(true);
      expect(isSafePathSegment('MixedCase')).to.equal(true);
    });

    it('rejects empty, traversal, slashes, dots, and non-strings', () => {
      expect(isSafePathSegment('')).to.equal(false);
      expect(isSafePathSegment('..')).to.equal(false);
      expect(isSafePathSegment('a/b')).to.equal(false);
      expect(isSafePathSegment('a\\b')).to.equal(false);
      expect(isSafePathSegment('a.json')).to.equal(false);
      expect(isSafePathSegment('with space')).to.equal(false);
      expect(isSafePathSegment(null)).to.equal(false);
      expect(isSafePathSegment(undefined)).to.equal(false);
      expect(isSafePathSegment(123)).to.equal(false);
    });
  });

  describe('isCreatableColumnName', () => {
    it('accepts real-world header names including spaces and +', () => {
      expect(isCreatableColumnName('status')).to.equal(true);
      expect(isCreatableColumnName('prompt_en')).to.equal(true);
      expect(isCreatableColumnName('Source GSC+Keywords')).to.equal(true);
      expect(isCreatableColumnName('Reasoning')).to.equal(true);
    });

    it('rejects empty, over-long, control-char, and non-string names', () => {
      expect(isCreatableColumnName('')).to.equal(false);
      expect(isCreatableColumnName('a'.repeat(MAX_NEW_COLUMN_NAME_LENGTH + 1))).to.equal(false);
      expect(isCreatableColumnName('bad\nname')).to.equal(false);
      expect(isCreatableColumnName('with/slash')).to.equal(false);
      expect(isCreatableColumnName('tab\tname')).to.equal(false);
      expect(isCreatableColumnName(null)).to.equal(false);
      expect(isCreatableColumnName(123)).to.equal(false);
    });
  });

  describe('publishToHlx', () => {
    it('skips publishing when no admin key is configured', async () => {
      const fetchStub = sinon.stub();
      await publishToHlx('p/q.json', log, { fetch: fetchStub, adminKey: '' });
      expect(fetchStub).to.not.have.been.called;
      expect(log.warn).to.have.been.called;
    });

    it('calls preview then live with the auth cookie', async () => {
      const fetchStub = sinon.stub().resolves({ ok: true, status: 200 });
      await publishToHlx('customer/strategic-recommendations/strategic-recommendations-template.json', log, {
        fetch: fetchStub,
        adminKey: 'secret',
      });
      expect(fetchStub).to.have.been.calledTwice;
      const previewCall = fetchStub.getCall(0);
      const liveCall = fetchStub.getCall(1);
      expect(previewCall.args[0]).to.include('/preview/adobe/project-elmo-ui-data/main/customer/strategic-recommendations/');
      expect(liveCall.args[0]).to.include('/live/adobe/project-elmo-ui-data/main/customer/strategic-recommendations/');
      expect(previewCall.args[1].headers.Cookie).to.equal('auth_token=secret');
    });

    it('warns and continues when a publish call returns non-ok', async () => {
      const fetchStub = sinon.stub();
      fetchStub.onCall(0).resolves({ ok: false, status: 503 });
      fetchStub.onCall(1).resolves({ ok: true, status: 200 });
      await publishToHlx('p/q.json', log, { fetch: fetchStub, adminKey: 'secret' });
      expect(fetchStub).to.have.been.calledTwice;
      expect(log.warn).to.have.been.called;
    });

    it('warns and continues when a publish call throws', async () => {
      const fetchStub = sinon.stub();
      fetchStub.onCall(0).rejects(new Error('network down'));
      fetchStub.onCall(1).resolves({ ok: true, status: 200 });
      await publishToHlx('p/q.json', log, { fetch: fetchStub, adminKey: 'secret' });
      expect(fetchStub).to.have.been.calledTwice;
    });
  });

  describe('patchSheetRow', () => {
    const sheets = () => ({
      Semrush: {
        headers: ['topic_id', 'prompt', 'deleted'],
        rows: [
          ['111', 'first prompt', ''],
          ['222', 'second prompt', ''],
          ['222', 'duplicate match candidate', ''],
        ],
      },
      'Citation Attempt': {
        headers: ['source_url', 'prompt', 'deleted'],
        rows: [
          ['https://x.com', 'cite prompt', ''],
        ],
      },
    });

    const baseArgs = {
      sharepointPath: '/sites/elmo-ui-data/customer/strategic-recommendations/strategic-recommendations-template.xlsx',
      publishPath: 'customer/strategic-recommendations/strategic-recommendations-template.json',
    };
    let baseEnv;

    beforeEach(() => {
      baseEnv = { env: { ADMIN_HLX_API_KEY: 'k' }, log };
    });

    it('updates the matching row, uploads the new workbook, and republishes', async () => {
      const initialBuffer = await buildWorkbookBuffer(sheets());
      const { sharepointClient, document, uploaded } = buildStubClient({ initialBuffer });
      const fetchStub = sinon.stub().resolves({ ok: true, status: 200 });

      const result = await patchSheetRow(
        {
          ...baseArgs,
          sheet: 'Semrush',
          match: { topic_id: '111', prompt: 'first prompt' },
          values: { deleted: 'true' },
        },
        baseEnv,
        { sharepointClient, fetch: fetchStub, adminKey: 'k' },
      );

      expect(result).to.deep.include({
        rowNumber: 2,
        updated: { deleted: 'true' },
      });
      expect(document.uploadRawDocument).to.have.been.calledOnce;
      expect(fetchStub).to.have.been.calledTwice; // preview + live

      const verifyWorkbook = new ExcelJS.Workbook();
      await verifyWorkbook.xlsx.load(uploaded.buffer);
      const semrush = verifyWorkbook.getWorksheet('Semrush');
      expect(semrush.getRow(2).getCell(3).value).to.equal('true'); // deleted column for first row
      expect(semrush.getRow(3).getCell(3).value).to.satisfy((v) => v === null || v === '' || v === undefined);
    });

    it('matches rows whose cells are stored as rich text or formula objects', async () => {
      // Build a workbook by hand so we can plant non-plain-string cell values.
      const workbook = new ExcelJS.Workbook();
      const worksheet = workbook.addWorksheet('Semrush');
      worksheet.addRow(['topic_id', 'prompt', 'deleted']);
      const richTextRow = worksheet.addRow(['111', null, '']);
      richTextRow.getCell(2).value = {
        richText: [{ text: 'first ' }, { text: 'prompt' }],
      };
      const formulaRow = worksheet.addRow(['222', null, '']);
      formulaRow.getCell(2).value = { formula: 'A1', result: 'second prompt' };
      const initialBuffer = await workbook.xlsx.writeBuffer();

      const { sharepointClient, document } = buildStubClient({ initialBuffer });
      const result = await patchSheetRow(
        {
          ...baseArgs,
          sheet: 'Semrush',
          match: { topic_id: '222', prompt: 'second prompt' },
          values: { deleted: 'true' },
        },
        baseEnv,
        { sharepointClient, fetch: sinon.stub().resolves({ ok: true, status: 200 }), adminKey: 'k' },
      );
      expect(result.rowNumber).to.equal(3);
      expect(document.uploadRawDocument).to.have.been.calledOnce;
    });

    it('returns 404 when the workbook does not exist on SharePoint', async () => {
      const { sharepointClient } = buildStubClient({
        initialBuffer: await buildWorkbookBuffer(sheets()),
        exists: false,
      });
      try {
        await patchSheetRow(
          {
            ...baseArgs,
            sheet: 'Semrush',
            match: { topic_id: '111' },
            values: { deleted: 'true' },
          },
          baseEnv,
          { sharepointClient, fetch: sinon.stub() },
        );
        expect.fail('Expected patchSheetRow to throw');
      } catch (e) {
        expect(e.statusCode).to.equal(404);
        expect(e.message).to.match(/Workbook not found/);
      }
    });

    it('returns 404 when the worksheet name is not found', async () => {
      const initialBuffer = await buildWorkbookBuffer(sheets());
      const { sharepointClient } = buildStubClient({ initialBuffer });
      try {
        await patchSheetRow(
          {
            ...baseArgs,
            sheet: 'Unknown',
            match: { topic_id: '111' },
            values: { deleted: 'true' },
          },
          baseEnv,
          { sharepointClient, fetch: sinon.stub() },
        );
        expect.fail('Expected throw');
      } catch (e) {
        expect(e.statusCode).to.equal(404);
        expect(e.message).to.match(/Worksheet "Unknown" not found/);
      }
    });

    it('returns 400 when match references an unknown column', async () => {
      const initialBuffer = await buildWorkbookBuffer(sheets());
      const { sharepointClient } = buildStubClient({ initialBuffer });
      try {
        await patchSheetRow(
          {
            ...baseArgs,
            sheet: 'Semrush',
            match: { nonexistent_column: '111' },
            values: { deleted: 'true' },
          },
          baseEnv,
          { sharepointClient, fetch: sinon.stub() },
        );
        expect.fail('Expected throw');
      } catch (e) {
        expect(e.statusCode).to.equal(400);
        expect(e.message).to.match(/Unknown match column/);
      }
    });

    it('creates a value column that does not exist yet, then writes it', async () => {
      const initialBuffer = await buildWorkbookBuffer(sheets());
      const { sharepointClient, document, uploaded } = buildStubClient({ initialBuffer });

      const result = await patchSheetRow(
        {
          ...baseArgs,
          sheet: 'Semrush',
          match: { topic_id: '111', prompt: 'first prompt' },
          values: { status: 'dismissed' },
        },
        baseEnv,
        { sharepointClient, fetch: sinon.stub().resolves({ ok: true, status: 200 }), adminKey: 'k' },
      );

      expect(result).to.deep.include({ rowNumber: 2, updated: { status: 'dismissed' } });
      expect(document.uploadRawDocument).to.have.been.calledOnce;

      const verifyWorkbook = new ExcelJS.Workbook();
      await verifyWorkbook.xlsx.load(uploaded.buffer);
      const semrush = verifyWorkbook.getWorksheet('Semrush');
      // The new column is appended after the 3 existing headers (topic_id, prompt, deleted).
      expect(semrush.getRow(1).getCell(4).value).to.equal('status');
      // The matched row gets the value...
      expect(semrush.getRow(2).getCell(4).value).to.equal('dismissed');
      // ...and non-matched rows leave the new cell empty.
      expect(semrush.getRow(3).getCell(4).value).to.satisfy((v) => v === null || v === '' || v === undefined);
    });

    it('creates multiple new value columns in one update, in input order', async () => {
      const initialBuffer = await buildWorkbookBuffer(sheets());
      const { sharepointClient, uploaded } = buildStubClient({ initialBuffer });

      await patchSheetRow(
        {
          ...baseArgs,
          sheet: 'Semrush',
          match: { topic_id: '111' },
          values: { status: 'dismissed', priority: 'low' },
        },
        baseEnv,
        { sharepointClient, fetch: sinon.stub().resolves({ ok: true, status: 200 }), adminKey: 'k' },
      );

      const verifyWorkbook = new ExcelJS.Workbook();
      await verifyWorkbook.xlsx.load(uploaded.buffer);
      const semrush = verifyWorkbook.getWorksheet('Semrush');
      // Existing headers occupy cols 1-3; the two new columns are appended at 4 and 5.
      expect(semrush.getRow(1).getCell(4).value).to.equal('status');
      expect(semrush.getRow(1).getCell(5).value).to.equal('priority');
      expect(semrush.getRow(2).getCell(4).value).to.equal('dismissed');
      expect(semrush.getRow(2).getCell(5).value).to.equal('low');
    });

    it('returns 400 when a new value column name is invalid', async () => {
      const initialBuffer = await buildWorkbookBuffer(sheets());
      const { sharepointClient, document } = buildStubClient({ initialBuffer });
      try {
        await patchSheetRow(
          {
            ...baseArgs,
            sheet: 'Semrush',
            match: { topic_id: '111' },
            values: { 'bad/col': 'x' },
          },
          baseEnv,
          { sharepointClient, fetch: sinon.stub() },
        );
        expect.fail('Expected throw');
      } catch (e) {
        expect(e.statusCode).to.equal(400);
        expect(e.message).to.match(/Cannot create column/);
      }
      // No write happens when column creation is rejected.
      expect(document.uploadRawDocument).to.not.have.been.called;
    });

    it('returns 404 when no row matches', async () => {
      const initialBuffer = await buildWorkbookBuffer(sheets());
      const { sharepointClient } = buildStubClient({ initialBuffer });
      try {
        await patchSheetRow(
          {
            ...baseArgs,
            sheet: 'Semrush',
            match: { topic_id: 'does-not-exist' },
            values: { deleted: 'true' },
          },
          baseEnv,
          { sharepointClient, fetch: sinon.stub() },
        );
        expect.fail('Expected throw');
      } catch (e) {
        expect(e.statusCode).to.equal(404);
      }
    });

    it('returns 409 when match criteria are ambiguous', async () => {
      const initialBuffer = await buildWorkbookBuffer(sheets());
      const { sharepointClient } = buildStubClient({ initialBuffer });
      try {
        await patchSheetRow(
          {
            ...baseArgs,
            sheet: 'Semrush',
            match: { topic_id: '222' }, // matches 2 rows in fixture
            values: { deleted: 'true' },
          },
          baseEnv,
          { sharepointClient, fetch: sinon.stub() },
        );
        expect.fail('Expected throw');
      } catch (e) {
        expect(e.statusCode).to.equal(409);
        expect(e.message).to.match(/ambiguous/);
      }
    });

    it('skips publish when ADMIN_HLX_API_KEY is missing but still uploads', async () => {
      const initialBuffer = await buildWorkbookBuffer(sheets());
      const { sharepointClient, document } = buildStubClient({ initialBuffer });
      const fetchStub = sinon.stub();
      await patchSheetRow(
        {
          ...baseArgs,
          sheet: 'Semrush',
          match: { topic_id: '111', prompt: 'first prompt' },
          values: { deleted: 'true' },
        },
        { env: {}, log },
        { sharepointClient, fetch: fetchStub, adminKey: '' },
      );
      expect(document.uploadRawDocument).to.have.been.calledOnce;
      expect(fetchStub).to.not.have.been.called;
    });

    it('falls back to creating its own SharePoint client when none is injected', async () => {
      const initialBuffer = await buildWorkbookBuffer(sheets());
      const { sharepointClient, document } = buildStubClient({ initialBuffer });
      // Import dynamically with a stubbed createSharePointClient.
      const esmock = (await import('esmock')).default;
      const mod = await esmock(
        '../../../src/controllers/llmo/llmo-sheet-write.js',
        {
          '../../../src/controllers/llmo/llmo-onboarding.js': {
            createSharePointClient: sinon.stub().resolves(sharepointClient),
          },
        },
      );
      const result = await mod.patchSheetRow(
        {
          ...baseArgs,
          sheet: 'Semrush',
          match: { topic_id: '111' },
          values: { deleted: 'true' },
        },
        baseEnv,
        { fetch: sinon.stub().resolves({ ok: true, status: 200 }), adminKey: 'k' },
      );
      expect(result.rowNumber).to.equal(2);
      expect(document.uploadRawDocument).to.have.been.calledOnce;
    });
  });

  describe('patchSheetRows (batch)', () => {
    const sheets = () => ({
      Semrush: {
        headers: ['topic_id', 'prompt', 'deleted'],
        rows: [
          ['111', 'first prompt', ''],
          ['222', 'second prompt', ''],
          ['333', 'third prompt', ''],
        ],
      },
      'Citation Attempt': {
        headers: ['source_url', 'prompt', 'deleted'],
        rows: [
          ['https://x.com', 'cite prompt', ''],
        ],
      },
    });
    const baseArgs = {
      sharepointPath: '/sites/elmo-ui-data/customer/strategic-recommendations/strategic-recommendations-template.xlsx',
      publishPath: 'customer/strategic-recommendations/strategic-recommendations-template.json',
    };
    let baseEnv;

    beforeEach(() => {
      baseEnv = { env: { ADMIN_HLX_API_KEY: 'k' }, log };
    });

    it('applies multiple updates across worksheets in a single round-trip', async () => {
      const initialBuffer = await buildWorkbookBuffer(sheets());
      const { sharepointClient, document, uploaded } = buildStubClient({ initialBuffer });
      const fetchStub = sinon.stub().resolves({ ok: true, status: 200 });

      const { results } = await patchSheetRows(
        {
          ...baseArgs,
          updates: [
            { sheet: 'Semrush', match: { topic_id: '111', prompt: 'first prompt' }, values: { deleted: 'true' } },
            { sheet: 'Semrush', match: { topic_id: '333', prompt: 'third prompt' }, values: { deleted: 'true' } },
            { sheet: 'Citation Attempt', match: { source_url: 'https://x.com' }, values: { deleted: 'true' } },
          ],
        },
        baseEnv,
        { sharepointClient, fetch: fetchStub, adminKey: 'k' },
      );

      expect(results).to.have.lengthOf(3);
      expect(results[0]).to.deep.equal({ sheet: 'Semrush', rowNumber: 2, updated: { deleted: 'true' } });
      expect(results[1]).to.deep.equal({ sheet: 'Semrush', rowNumber: 4, updated: { deleted: 'true' } });
      expect(results[2]).to.deep.equal({ sheet: 'Citation Attempt', rowNumber: 2, updated: { deleted: 'true' } });
      // One download, one upload, one preview+live publish.
      expect(document.getDocumentContent).to.have.been.calledOnce;
      expect(document.uploadRawDocument).to.have.been.calledOnce;
      expect(fetchStub).to.have.been.calledTwice;

      // Verify all three target cells were written and the non-matching middle row was untouched.
      const verifyWorkbook = new ExcelJS.Workbook();
      await verifyWorkbook.xlsx.load(uploaded.buffer);
      const semrush = verifyWorkbook.getWorksheet('Semrush');
      // row 111 (rowNumber 2 — header is row 1)
      expect(semrush.getRow(2).getCell(3).value).to.equal('true');
      // row 222 untouched
      expect(semrush.getRow(3).getCell(3).value)
        .to.satisfy((v) => v === null || v === '' || v === undefined);
      // row 333
      expect(semrush.getRow(4).getCell(3).value).to.equal('true');
      const citation = verifyWorkbook.getWorksheet('Citation Attempt');
      expect(citation.getRow(2).getCell(3).value).to.equal('true');
    });

    it('is all-or-nothing: a single failing entry aborts the upload', async () => {
      const initialBuffer = await buildWorkbookBuffer(sheets());
      const { sharepointClient, document } = buildStubClient({ initialBuffer });

      try {
        await patchSheetRows(
          {
            ...baseArgs,
            updates: [
              { sheet: 'Semrush', match: { topic_id: '111' }, values: { deleted: 'true' } },
              { sheet: 'Semrush', match: { topic_id: 'does-not-exist' }, values: { deleted: 'true' } },
              { sheet: 'Semrush', match: { topic_id: '333' }, values: { deleted: 'true' } },
            ],
          },
          baseEnv,
          { sharepointClient, fetch: sinon.stub(), adminKey: 'k' },
        );
        expect.fail('Expected throw');
      } catch (e) {
        expect(e.statusCode).to.equal(404);
        expect(e.message).to.match(/updates\[1\]/);
      }
      // Workbook download happened, but upload + publish did not.
      expect(document.getDocumentContent).to.have.been.calledOnce;
      expect(document.uploadRawDocument).to.not.have.been.called;
    });

    it('surfaces the offending index for unknown match columns', async () => {
      const initialBuffer = await buildWorkbookBuffer(sheets());
      const { sharepointClient } = buildStubClient({ initialBuffer });

      try {
        await patchSheetRows(
          {
            ...baseArgs,
            updates: [
              { sheet: 'Semrush', match: { unknown: 'col' }, values: { deleted: 'true' } },
            ],
          },
          baseEnv,
          { sharepointClient, fetch: sinon.stub() },
        );
        expect.fail('Expected throw');
      } catch (e) {
        // Single-update batches drop the prefix for back-compat with the original wording.
        expect(e.statusCode).to.equal(400);
        expect(e.message).to.match(/Unknown match column/);
        expect(e.message).to.not.match(/updates\[0\]/);
      }
    });

    it('creates a missing value column once and reuses it across batch entries', async () => {
      const initialBuffer = await buildWorkbookBuffer(sheets());
      const { sharepointClient, uploaded } = buildStubClient({ initialBuffer });

      const { results } = await patchSheetRows(
        {
          ...baseArgs,
          updates: [
            { sheet: 'Semrush', match: { topic_id: '111' }, values: { status: 'dismissed' } },
            { sheet: 'Semrush', match: { topic_id: '333' }, values: { status: 'dismissed' } },
          ],
        },
        baseEnv,
        { sharepointClient, fetch: sinon.stub().resolves({ ok: true, status: 200 }), adminKey: 'k' },
      );

      expect(results).to.have.lengthOf(2);

      const verifyWorkbook = new ExcelJS.Workbook();
      await verifyWorkbook.xlsx.load(uploaded.buffer);
      const semrush = verifyWorkbook.getWorksheet('Semrush');
      // Column created exactly once at index 4 (after topic_id, prompt, deleted) — not duplicated.
      expect(semrush.getRow(1).getCell(4).value).to.equal('status');
      expect(semrush.getRow(1).getCell(5).value).to.satisfy((v) => v === null || v === '' || v === undefined);
      expect(semrush.getRow(2).getCell(4).value).to.equal('dismissed'); // topic_id 111
      expect(semrush.getRow(4).getCell(4).value).to.equal('dismissed'); // topic_id 333
    });

    it('discards an earlier entry\'s new column when a later entry fails (all-or-nothing)', async () => {
      const initialBuffer = await buildWorkbookBuffer(sheets());
      const { sharepointClient, document } = buildStubClient({ initialBuffer });

      try {
        await patchSheetRows(
          {
            ...baseArgs,
            updates: [
              // First entry creates the `status` column in the in-memory workbook...
              { sheet: 'Semrush', match: { topic_id: '111' }, values: { status: 'dismissed' } },
              // ...then a later entry fails to match, aborting before any upload.
              { sheet: 'Semrush', match: { topic_id: 'does-not-exist' }, values: { status: 'dismissed' } },
            ],
          },
          baseEnv,
          { sharepointClient, fetch: sinon.stub(), adminKey: 'k' },
        );
        expect.fail('Expected throw');
      } catch (e) {
        expect(e.statusCode).to.equal(404);
        expect(e.message).to.match(/updates\[1\]/);
      }
      // The workbook was downloaded and mutated in memory, but never uploaded —
      // so the newly created `status` column is discarded with the rest of the batch.
      expect(document.getDocumentContent).to.have.been.calledOnce;
      expect(document.uploadRawDocument).to.not.have.been.called;
    });

    it('worksheet-not-found reports the entry index', async () => {
      const initialBuffer = await buildWorkbookBuffer(sheets());
      const { sharepointClient } = buildStubClient({ initialBuffer });
      try {
        await patchSheetRows(
          {
            ...baseArgs,
            updates: [
              { sheet: 'Semrush', match: { topic_id: '111' }, values: { deleted: 'true' } },
              { sheet: 'Nonexistent', match: { x: '1' }, values: { y: '2' } },
            ],
          },
          baseEnv,
          { sharepointClient, fetch: sinon.stub() },
        );
        expect.fail('Expected throw');
      } catch (e) {
        expect(e.statusCode).to.equal(404);
        expect(e.message).to.match(/updates\[1\]/);
        expect(e.message).to.match(/Nonexistent/);
      }
    });
  });

  describe('appendSheetRow', () => {
    const COLUMNS = ['id', 'persona', 'deleted'];
    const args = (overrides = {}) => ({
      sharepointPath: '/sites/elmo-ui-data/customer-x/sr/sr.xlsx',
      publishPath: 'customer-x/sr/sr.json',
      sheet: 'shared-Personas',
      columns: COLUMNS,
      values: { id: 'p2', persona: 'New', deleted: '' },
      ...overrides,
    });
    const deps = (sharepointClient) => ({
      sharepointClient, fetch: sinon.stub().resolves({ ok: true, status: 200 }), adminKey: 'k',
    });
    const load = async (buffer) => {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buffer);
      return wb;
    };

    it('creates the worksheet with a header row on first use and leaves other sheets alone', async () => {
      const initialBuffer = await buildWorkbookBuffer({
        'shared-Semrush': { headers: ['prompt'], rows: [['p']] },
      });
      const { sharepointClient, document, uploaded } = buildStubClient({ initialBuffer });

      const result = await appendSheetRow(args(), { env: {}, log }, deps(sharepointClient));

      expect(result).to.deep.equal({
        sheet: 'shared-Personas', rowNumber: 2, updated: false, row: args().values,
      });
      expect(document.uploadRawDocument).to.have.been.calledOnce;
      const wb = await load(uploaded.buffer);
      const ws = wb.getWorksheet('shared-Personas');
      expect(ws.getRow(1).values.slice(1)).to.deep.equal(COLUMNS);
      expect(ws.getRow(2).getCell(2).value).to.equal('New');
      expect(wb.getWorksheet('shared-Semrush').getRow(2).getCell(1).value).to.equal('p');
    });

    it('appends after existing rows and adds missing header columns', async () => {
      const initialBuffer = await buildWorkbookBuffer({
        'shared-Personas': { headers: ['id', 'persona'], rows: [['p1', 'Old']] },
      });
      const { sharepointClient, uploaded } = buildStubClient({ initialBuffer });

      const result = await appendSheetRow(args(), { env: {}, log }, deps(sharepointClient));

      expect(result.rowNumber).to.equal(3);
      const ws = (await load(uploaded.buffer)).getWorksheet('shared-Personas');
      expect(ws.getRow(1).getCell(3).value).to.equal('deleted');
      expect(ws.getRow(2).getCell(2).value).to.equal('Old');
      expect(ws.getRow(3).getCell(1).value).to.equal('p2');
    });

    it('passes existing rows to rejectIf and throws 409 without uploading when rejected', async () => {
      const initialBuffer = await buildWorkbookBuffer({
        'shared-Personas': { headers: COLUMNS, rows: [['p1', 'Old', '']] },
      });
      const { sharepointClient, document } = buildStubClient({ initialBuffer });
      const rejectIf = sinon.stub().returns('duplicate');

      await expect(appendSheetRow(args({ rejectIf }), { env: {}, log }, deps(sharepointClient)))
        .to.be.rejectedWith('duplicate')
        .and.eventually.have.property('statusCode', 409);
      expect(rejectIf).to.have.been.calledWith([{ id: 'p1', persona: 'Old', deleted: '' }]);
      expect(document.uploadRawDocument).not.to.have.been.called;
    });

    it('updates the first row updateWith returns values for instead of appending', async () => {
      const initialBuffer = await buildWorkbookBuffer({
        'shared-Personas': {
          headers: COLUMNS,
          rows: [['p1', 'Old', ''], ['p2', 'Mid', ''], ['p3', 'Mid', '']],
        },
      });
      const { sharepointClient, uploaded } = buildStubClient({ initialBuffer });
      const updateWith = sinon.stub()
        .callsFake((r) => (r.persona === 'Mid' ? { deleted: 'now' } : null));

      const result = await appendSheetRow(
        args({ updateWith }),
        { env: {}, log },
        deps(sharepointClient),
      );

      expect(result).to.deep.equal({
        sheet: 'shared-Personas', rowNumber: 3, updated: true, row: { id: 'p2', persona: 'Mid', deleted: 'now' },
      });
      expect(updateWith).to.have.been.calledTwice;
      const ws = (await load(uploaded.buffer)).getWorksheet('shared-Personas');
      expect(ws.getRow(3).getCell(3).value).to.equal('now');
      expect(ws.getRow(4).getCell(3).value).to.equal('');
      expect(ws.rowCount).to.equal(4);
    });

    it('appends values when updateWith matches no row', async () => {
      const initialBuffer = await buildWorkbookBuffer({
        'shared-Personas': { headers: COLUMNS, rows: [['p1', 'Old', '']] },
      });
      const { sharepointClient, uploaded } = buildStubClient({ initialBuffer });

      const result = await appendSheetRow(
        args({ updateWith: () => null }),
        { env: {}, log },
        deps(sharepointClient),
      );

      expect(result).to.include({ rowNumber: 3, updated: false });
      const ws = (await load(uploaded.buffer)).getWorksheet('shared-Personas');
      expect(ws.getRow(3).getCell(1).value).to.equal('p2');
    });

    it('throws 404 when the workbook does not exist', async () => {
      const { sharepointClient } = buildStubClient({
        initialBuffer: await buildWorkbookBuffer({}),
        exists: false,
      });
      await expect(appendSheetRow(args(), { env: {}, log }, deps(sharepointClient)))
        .to.be.rejectedWith(/Workbook not found/)
        .and.eventually.have.property('statusCode', 404);
    });
  });
});
