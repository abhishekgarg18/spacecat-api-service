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
import esmock from 'esmock';
import ExcelJS from 'exceljs';
import { appendSheetRow as realAppendSheetRow } from '../../../src/controllers/llmo/llmo-sheet-write.js';

use(sinonChai);

describe('custom-personas', () => {
  let sandbox;
  let appendSheetRow;
  let notifyPersonaRequest;
  let handleAddCustomPersona;
  let site;
  let context;
  const llmoConfig = { dataFolder: 'customer-x' };

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    appendSheetRow = sandbox.stub().callsFake(async ({ values }) => ({
      sheet: 'shared-Personas', rowNumber: 2, updated: false, row: values,
    }));
    notifyPersonaRequest = sandbox.stub().resolves(true);
    ({ handleAddCustomPersona } = await esmock('../../../src/controllers/llmo/custom-personas.js', {
      '../../../src/controllers/llmo/llmo-sheet-write.js': { appendSheetRow },
      '../../../src/support/persona-request-alert.js': { notifyPersonaRequest },
    }));
    site = { getId: () => 'site-1', getBaseURL: () => 'https://www.example.com' };
    context = { env: { E: '1' }, log: { info: sandbox.stub() } };
  });

  afterEach(() => sandbox.restore());

  const call = (data) => handleAddCustomPersona({ ...context, data }, site, llmoConfig);

  it('appends a whitespace-collapsed persona row, notifies Slack, and returns 201', async () => {
    const res = await call({ persona: '  IT  managers ', description: ' Runs IT ' });

    expect(res.status).to.equal(201);
    const body = await res.json();
    expect(body).to.include({
      persona: 'IT managers', description: 'Runs IT', deleted: '', source: 'custom',
    });
    expect(body.id).to.match(/^[0-9a-f-]{36}$/);
    expect(body.created_at).to.be.a('string');

    const [args, ctx] = appendSheetRow.firstCall.args;
    expect(args).to.include({
      sharepointPath: '/sites/elmo-ui-data/customer-x/strategic-recommendations/strategic_recommendations_template.xlsx',
      publishPath: 'customer-x/strategic-recommendations/strategic_recommendations_template.json',
      sheet: 'shared-Personas',
    });
    expect(args.columns).to.deep.equal(['id', 'persona', 'description', 'created_at', 'deleted', 'source']);
    expect(args.values).to.deep.equal(body);
    expect(args.updateWith).to.equal(undefined);
    expect(ctx).to.deep.equal({ env: context.env, log: context.log });
    expect(notifyPersonaRequest).to.have.been.calledOnceWith({
      action: 'added',
      source: 'custom',
      baseURL: 'https://www.example.com',
      siteId: 'site-1',
      persona: 'IT managers',
      description: 'Runs IT',
    }, context.env, context.log);
    expect(context.log.info).to.have.been.calledWithMatch(/added persona row for site site-1: .*"persona":"IT managers"/);
  });

  it('collapses a non-breaking space instead of rejecting it', async () => {
    const res = await call({ persona: 'IT\u00a0managers' });
    expect(res.status).to.equal(201);
    expect((await res.json()).persona).to.equal('IT managers');
  });

  ['R&D leads', 'C++ developers', 'Moms/dads (EU)', 'Kid’s parents — 30-45', 'Café owners'].forEach((persona) => {
    it(`accepts the name ${persona}`, async () => {
      expect((await call({ persona })).status).to.equal(201);
    });
  });

  describe('deleted: true', () => {
    it('soft-deletes a live custom persona in place, notifies Slack, and returns 200', async () => {
      const existing = {
        id: 'p-1', persona: 'IT Managers', description: 'Runs IT', created_at: '2026-10-01T00:00:00Z', deleted: '', source: 'custom',
      };
      appendSheetRow.callsFake(async ({ updateWith }) => {
        const updates = updateWith(existing);
        return {
          sheet: 'shared-Personas', rowNumber: 3, updated: true, row: { ...existing, ...updates },
        };
      });

      const res = await call({ persona: ' it   managers ', deleted: true });

      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body).to.include({ id: 'p-1', persona: 'IT Managers', source: 'custom' });
      expect(body.deleted).to.match(/^\d{4}-\d{2}-\d{2}T/);
      const [args] = appendSheetRow.firstCall.args;
      expect(args.rejectIf).to.equal(undefined);
      expect(args.updateWith({ ...existing, deleted: '2026-10-02T00:00:00Z' })).to.equal(null);
      expect(args.updateWith({ ...existing, persona: 'Other' })).to.equal(null);
      expect(notifyPersonaRequest).to.have.been.calledOnceWith({
        action: 'deleted',
        source: 'custom',
        baseURL: 'https://www.example.com',
        siteId: 'site-1',
        persona: 'IT Managers',
        description: 'Runs IT',
      }, context.env, context.log);
    });

    it('treats a custom row without a source column as custom', async () => {
      appendSheetRow.resolves({
        sheet: 'shared-Personas',
        rowNumber: 3,
        updated: true,
        row: {
          id: 'p-1', persona: 'a', description: '', created_at: '', deleted: '2026-10-02T00:00:00Z', source: '',
        },
      });
      await call({ persona: 'a', deleted: true });
      expect(notifyPersonaRequest.firstCall.args[0]).to.include({ action: 'deleted', source: 'custom' });
    });

    it('records a generated persona deletion as a new deleted row when no live custom row matches', async () => {
      const res = await call({ persona: 'Deal seeker', description: 'ignored', deleted: true });

      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body).to.include({ persona: 'Deal seeker', description: '', source: 'generated' });
      expect(body.deleted).to.equal(body.created_at);
      expect(appendSheetRow.firstCall.args[0].values).to.deep.equal(body);
      expect(notifyPersonaRequest.firstCall.args[0]).to.include({
        action: 'deleted', source: 'generated', persona: 'Deal seeker', description: '',
      });
    });

    it('deletes a generated name longer than the add limit and outside the add pattern', async () => {
      const persona = `Budget-conscious "first home" buyers comparing ${'x'.repeat(80)} (US)`;
      expect(persona.length).to.be.greaterThan(120);
      const res = await call({ persona, deleted: true });
      expect(res.status).to.equal(200);
      expect((await res.json()).persona).to.equal(persona);
    });

    it('stores a delete name trimmed but not collapsed, so the UI can match it exactly', async () => {
      const res = await call({ persona: ' Deal  seekers "EU" ', deleted: true });
      expect(res.status).to.equal(200);
      expect((await res.json()).persona).to.equal('Deal  seekers "EU"');
    });

    it('rejects a delete name over 500 characters', async () => {
      const res = await call({ persona: 'a'.repeat(501), deleted: true });
      expect(res.status).to.equal(400);
      expect(res.headers.get('x-error')).to.match(/at most 500/);
    });
  });

  it('defaults description to empty', async () => {
    const res = await call({ persona: 'IT managers' });
    expect(res.status).to.equal(201);
    expect(appendSheetRow.firstCall.args[0].values.description).to.equal('');
  });

  it('rejects duplicates among non-deleted rows, case- and whitespace-insensitively', async () => {
    await call({ persona: 'IT Managers' });
    const { rejectIf } = appendSheetRow.firstCall.args[0];
    expect(rejectIf([{ persona: ' it   managers ', deleted: '' }])).to.match(/already exists/);
    expect(rejectIf([{ persona: 'it managers', deleted: '2026-10-01T00:00:00Z' }])).to.equal(null);
    expect(rejectIf([{ persona: 'Other', deleted: '' }])).to.equal(null);
  });

  [
    [null, /must be an object/],
    [[], /must be an object/],
    [{ persona: 'a', extra: 1 }, /must be an object/],
    [{}, /persona must be a non-empty string/],
    [{ persona: '   ' }, /persona must be a non-empty string/],
    [{ persona: 'a', description: 3 }, /description must be a string/],
    [{ persona: 'a', deleted: 'true' }, /deleted must be a boolean/],
    [{ persona: 'a'.repeat(101) }, /at most 100/],
    [{ persona: 'IT\tmanagers' }, /single line/],
    [{ persona: 'IT\nmanagers' }, /single line/],
    [{ persona: 'say "hi"' }, /basic punctuation/],
    [{ persona: 'a {b}' }, /basic punctuation/],
    [{ persona: 'a `b`' }, /basic punctuation/],
    [{ persona: '<b>a</b>' }, /basic punctuation/],
    [{ persona: 'IT\u200bmanagers' }, /basic punctuation/],
    [{ persona: 'IT\u202emanagers' }, /basic punctuation/],
    [{ persona: 'a', description: 'd'.repeat(1001) }, /at most 1000/],
  ].forEach(([data, message], i) => {
    it(`returns 400 for invalid body #${i}`, async () => {
      const res = await call(data);
      expect(res.status).to.equal(400);
      expect(res.headers.get('x-error')).to.match(message);
      expect(appendSheetRow).not.to.have.been.called;
    });
  });

  it('maps a missing workbook to 404 and a rejection to 409 without notifying', async () => {
    appendSheetRow.onFirstCall().rejects(Object.assign(new Error('missing'), { statusCode: 404 }));
    appendSheetRow.onSecondCall().rejects(Object.assign(new Error('A persona named "a" already exists'), { statusCode: 409 }));

    expect((await call({ persona: 'a' })).status).to.equal(404);
    const conflict = await call({ persona: 'a' });
    expect(conflict.status).to.equal(409);
    expect((await conflict.json()).message).to.match(/already exists/);
    expect(notifyPersonaRequest).not.to.have.been.called;
  });

  it('rethrows unexpected errors', async () => {
    appendSheetRow.rejects(new Error('sharepoint down'));
    await expect(call({ persona: 'a' })).to.be.rejectedWith('sharepoint down');
  });
});

describe('custom-personas against the real sheet writer', () => {
  let sandbox;
  let handleAddCustomPersona;
  let buffer;
  const site = { getId: () => 'site-1', getBaseURL: () => 'https://www.example.com' };

  const rows = async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    const ws = wb.getWorksheet('shared-Personas');
    const out = [];
    ws.eachRow((row, n) => {
      if (n > 1) {
        const [, , persona, , , deleted, source] = row.values;
        out.push({ persona, deleted: deleted ? 'yes' : '', source });
      }
    });
    return out;
  };

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('shared-Synthetic Personas').addRow(['persona']);
    buffer = await wb.xlsx.writeBuffer();
    const document = {
      exists: sandbox.stub().resolves(true),
      getDocumentContent: sandbox.stub().callsFake(async () => Buffer.from(buffer)),
      uploadRawDocument: sandbox.stub().callsFake(async (next) => {
        buffer = next;
      }),
    };
    const deps = {
      sharepointClient: { getDocument: sandbox.stub().returns(document) },
      fetch: sandbox.stub().resolves({ ok: true, status: 200 }),
      adminKey: 'k',
    };
    ({ handleAddCustomPersona } = await esmock('../../../src/controllers/llmo/custom-personas.js', {
      '../../../src/controllers/llmo/llmo-sheet-write.js': {
        appendSheetRow: (args, ctx) => realAppendSheetRow(args, ctx, deps),
      },
      '../../../src/support/persona-request-alert.js': { notifyPersonaRequest: sandbox.stub().resolves(true) },
    }));
  });

  afterEach(() => sandbox.restore());

  const call = (data) => handleAddCustomPersona({
    data, env: {}, log: { info: sandbox.stub(), warn: sandbox.stub() },
  }, site, { dataFolder: 'customer-x' });

  it('keeps the row table consistent across add, delete, re-add and generated deletion', async () => {
    expect((await call({ persona: 'IT  managers' })).status).to.equal(201);
    expect(await rows()).to.deep.equal([
      { persona: 'IT managers', deleted: '', source: 'custom' },
    ]);

    expect((await call({ persona: 'it managers' })).status).to.equal(409);

    expect((await call({ persona: 'IT Managers', deleted: true })).status).to.equal(200);
    expect(await rows()).to.deep.equal([
      { persona: 'IT managers', deleted: 'yes', source: 'custom' },
    ]);

    expect((await call({ persona: 'IT managers' })).status).to.equal(201);
    expect(await rows()).to.deep.equal([
      { persona: 'IT managers', deleted: 'yes', source: 'custom' },
      { persona: 'IT managers', deleted: '', source: 'custom' },
    ]);

    expect((await call({ persona: 'Deal seekers', deleted: true })).status).to.equal(200);
    expect((await call({ persona: 'Deal seekers' })).status).to.equal(201);
    expect(await rows()).to.deep.equal([
      { persona: 'IT managers', deleted: 'yes', source: 'custom' },
      { persona: 'IT managers', deleted: '', source: 'custom' },
      { persona: 'Deal seekers', deleted: 'yes', source: 'generated' },
      { persona: 'Deal seekers', deleted: '', source: 'custom' },
    ]);
  });
});
