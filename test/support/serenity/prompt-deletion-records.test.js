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
import sinon from 'sinon';
import {
  recordPromptDeletions,
  countLivePrompts,
  readPromptDeletionSummary,
  readPromptDeletionEvents,
  readDeletedPrompts,
  RECORD_FAILED_MESSAGE,
  COUNT_FAILED_MESSAGE,
  READ_FAILED_MESSAGE,
  DETAIL_DROPPED_MESSAGE,
} from '../../../src/support/serenity/prompt-deletion-records.js';
import { SerenityTransportError } from '../../../src/support/serenity/rest-transport.js';
import { ErrorWithStatusCode } from '../../../src/support/utils.js';

function fakeLog() {
  return { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
}

describe('prompt-deletion-records', () => {
  let log;

  beforeEach(() => {
    log = fakeLog();
  });

  describe('recordPromptDeletions', () => {
    it('uses the live RPC and omits sensitive fields from logs', async () => {
      const postgrestClient = {
        rpc: sinon.stub().resolves({ data: { inserted: 2, duplicates: 0 }, error: null }),
      };
      const rows = [{ brand_id: 'b', reason: 'prompt', prompt_count: 1 }];

      const result = await recordPromptDeletions(postgrestClient, rows, log, {
        organizationId: 'o', brandId: 'b', reason: 'prompt',
      });

      expect(result).to.deep.equal({ inserted: 2, duplicates: 0 });
      expect(postgrestClient.rpc.firstCall.args).to.deep.equal([
        'wrpc_record_serenity_prompt_deletions', { p_rows: rows },
      ]);
      expect(log.error).to.not.have.been.called;
    });

    it('normalises an array-shaped RPC response to its first element', async () => {
      const postgrestClient = {
        rpc: sinon.stub().resolves({ data: [{ inserted: 1, duplicates: 3 }], error: null }),
      };
      const result = await recordPromptDeletions(
        postgrestClient,
        [{ brand_id: 'b', reason: 'prompt', prompt_count: 1 }],
        log,
      );
      expect(result).to.deep.equal({ inserted: 1, duplicates: 3 });
    });

    it('skips empty rows without calling the RPC', async () => {
      const postgrestClient = { rpc: sinon.stub() };
      const result = await recordPromptDeletions(postgrestClient, [], log);
      expect(result).to.equal(null);
      expect(postgrestClient.rpc).to.not.have.been.called;
    });

    it('skips a non-array rows argument without calling the RPC', async () => {
      const postgrestClient = { rpc: sinon.stub() };
      const result = await recordPromptDeletions(postgrestClient, undefined, log);
      expect(result).to.equal(null);
      expect(postgrestClient.rpc).to.not.have.been.called;
    });

    it('logs and returns null on a PostgREST error, without prompt text or caller id', async () => {
      const postgrestClient = {
        rpc: sinon.stub().resolves({
          data: null,
          error: { message: 'failed at https://db.internal/rpc?prompt=secret-text for caller-secret-id' },
        }),
      };
      const rows = [{
        brand_id: 'b', reason: 'prompt', prompt_count: 1, deleted_by: 'caller-secret-id',
      }];

      const result = await recordPromptDeletions(postgrestClient, rows, log, {
        organizationId: 'org-1', brandId: 'brand-1', reason: 'prompt',
      });

      expect(result).to.equal(null);
      expect(log.error).to.have.been.calledOnce;
      const [line] = log.error.firstCall.args;
      expect(line.startsWith(`${RECORD_FAILED_MESSAGE} `)).to.equal(true);
      expect(line).to.not.include('caller-secret-id');
      expect(line).to.not.include('secret-text');
      expect(line).to.not.include('db.internal');
      const payload = JSON.parse(line.slice(RECORD_FAILED_MESSAGE.length + 1));
      expect(payload).to.deep.equal({
        organizationId: 'org-1',
        brandId: 'brand-1',
        reason: 'prompt',
        rowCount: 1,
        message: 'PostgREST request failed',
      });
    });

    it('logs and returns null when the RPC call throws', async () => {
      const postgrestClient = {
        rpc: sinon.stub().rejects(new Error('request https://db.internal/?prompt=secret-text failed for caller-secret-id')),
      };
      const result = await recordPromptDeletions(
        postgrestClient,
        [{ brand_id: 'b', reason: 'prompt', prompt_count: 1 }],
        log,
      );
      expect(result).to.equal(null);
      expect(log.error).to.have.been.calledOnce;
      const [line] = log.error.firstCall.args;
      expect(line.startsWith(`${RECORD_FAILED_MESSAGE} `)).to.equal(true);
      expect(line).to.not.include('secret-text');
      expect(line).to.not.include('caller-secret-id');
      expect(line).to.not.include('db.internal');
      expect(JSON.parse(line.slice(RECORD_FAILED_MESSAGE.length + 1)).message).to.equal('PostgREST request failed');
    });

    [
      ['a string', () => 'secret-text caller-secret-id'],
      ['an object', () => ({ toString: () => 'secret-text caller-secret-id' })],
    ].forEach(([label, makeError]) => {
      it(`does not stringify ${label} rejected by the recorder`, async () => {
        const postgrestClient = {
          // eslint-disable-next-line prefer-promise-reject-errors
          rpc: sinon.stub().callsFake(() => Promise.reject(makeError())),
        };
        const result = await recordPromptDeletions(
          postgrestClient,
          [{ brand_id: 'b', reason: 'prompt', prompt_count: 1 }],
          log,
        );
        expect(result).to.equal(null);
        expect(log.error).to.have.been.calledOnce;
        const [line] = log.error.firstCall.args;
        expect(line).to.not.include('secret-text');
        expect(line).to.not.include('caller-secret-id');
        expect(JSON.parse(line.slice(RECORD_FAILED_MESSAGE.length + 1)).message).to.equal('PostgREST request failed');
      });
    });

    [
      [401, 'Upstream authorization failed'],
      [500, 'Upstream request failed'],
    ].forEach(([status, message]) => {
      it(`redacts a transport ${status} failure from the recorder`, async () => {
        const postgrestClient = {
          rpc: sinon.stub().rejects(new SerenityTransportError(
            status,
            'request https://db.internal/?prompt=secret-text failed for caller-secret-id',
          )),
        };
        expect(await recordPromptDeletions(
          postgrestClient,
          [{ brand_id: 'b', reason: 'prompt', prompt_count: 1 }],
          log,
        )).to.equal(null);
        const [line] = log.error.firstCall.args;
        expect(line).to.not.include('secret-text');
        expect(line).to.not.include('caller-secret-id');
        expect(line).to.not.include('db.internal');
        expect(JSON.parse(line.slice(RECORD_FAILED_MESSAGE.length + 1)).message).to.equal(message);
      });
    });

    it('logs and returns null when the RPC answers with an unexpected shape', async () => {
      const postgrestClient = { rpc: sinon.stub().resolves({ data: { inserted: '2' }, error: null }) };
      const result = await recordPromptDeletions(
        postgrestClient,
        [{ brand_id: 'b', reason: 'prompt', prompt_count: 1 }],
        log,
      );
      expect(result).to.equal(null);
      expect(log.error).to.have.been.calledOnce;
    });

    it('never throws when log is absent', async () => {
      const postgrestClient = { rpc: sinon.stub().rejects(new Error('boom')) };
      await expect(recordPromptDeletions(
        postgrestClient,
        [{ brand_id: 'b', reason: 'prompt', prompt_count: 1 }],
        undefined,
      )).to.not.be.rejected;
    });

    it('retries once with detail stripped when an enriched batch fails, and succeeds', async () => {
      const rpc = sinon.stub();
      rpc.onCall(0).resolves({ data: null, error: { message: 'invalid detail' } });
      rpc.onCall(1).resolves({ data: { inserted: 1, duplicates: 0 }, error: null });
      const postgrestClient = { rpc };
      const rows = [{
        brand_id: 'b',
        reason: 'prompt',
        prompt_count: 1,
        semrush_prompt_id: 'q1',
        detail: { prompt_text: 'why is the sky blue', prompt_text_source: 'request' },
      }];

      const result = await recordPromptDeletions(postgrestClient, rows, log, {
        organizationId: 'org-1', brandId: 'brand-1', reason: 'prompt',
      });

      expect(result).to.deep.equal({ inserted: 1, duplicates: 0 });
      expect(rpc).to.have.been.calledTwice;
      // First call: the enriched row, detail intact.
      expect(rpc.firstCall.args[1]).to.deep.equal({ p_rows: rows });
      // Second call: the SAME canonical identity, detail entirely absent — never a
      // repaired or partial version of the rejected detail.
      expect(rpc.secondCall.args[1]).to.deep.equal({
        p_rows: [{
          brand_id: 'b', reason: 'prompt', prompt_count: 1, semrush_prompt_id: 'q1',
        }],
      });
      expect(log.error).to.not.have.been.called;
      expect(log.warn).to.have.been.calledOnce;
      const [line] = log.warn.firstCall.args;
      expect(line.startsWith(`${DETAIL_DROPPED_MESSAGE} `)).to.equal(true);
      expect(JSON.parse(line.slice(DETAIL_DROPPED_MESSAGE.length + 1))).to.deep.equal({
        organizationId: 'org-1', brandId: 'brand-1', reason: 'prompt', rowCount: 1,
      });
    });

    it('logs the final failure and returns null when both the enriched and the plain retry fail', async () => {
      const rpc = sinon.stub();
      rpc.onCall(0).resolves({ data: null, error: { message: 'invalid detail payload' } });
      rpc.onCall(1).rejects(new Error('db unreachable'));
      const postgrestClient = { rpc };
      const rows = [{
        brand_id: 'b', reason: 'prompt', prompt_count: 1, detail: { removal_reason: 'OTHER' },
      }];

      const result = await recordPromptDeletions(postgrestClient, rows, log, {
        organizationId: 'org-1', brandId: 'brand-1', reason: 'prompt',
      });

      expect(result).to.equal(null);
      expect(rpc).to.have.been.calledTwice;
      expect(log.warn).to.not.have.been.called;
      expect(log.error).to.have.been.calledOnce;
      const [line] = log.error.firstCall.args;
      expect(line.startsWith(`${RECORD_FAILED_MESSAGE} `)).to.equal(true);
      const payload = JSON.parse(line.slice(RECORD_FAILED_MESSAGE.length + 1));
      expect(payload).to.deep.equal({
        organizationId: 'org-1',
        brandId: 'brand-1',
        reason: 'prompt',
        rowCount: 1,
        message: 'PostgREST request failed',
        detailDropped: true,
      });
    });

    it('does not retry when no row in the batch carried a detail key (plain-ledger failure path unchanged)', async () => {
      const rpc = sinon.stub().resolves({ data: null, error: { message: 'down' } });
      const postgrestClient = { rpc };
      const rows = [{ brand_id: 'b', reason: 'market', prompt_count: 3 }];

      const result = await recordPromptDeletions(postgrestClient, rows, log, {
        organizationId: 'org-1', brandId: 'brand-1', reason: 'market',
      });

      expect(result).to.equal(null);
      expect(rpc).to.have.been.calledOnce;
      expect(log.error).to.have.been.calledOnce;
      const [line] = log.error.firstCall.args;
      const payload = JSON.parse(line.slice(RECORD_FAILED_MESSAGE.length + 1));
      expect(payload).to.deep.equal({
        organizationId: 'org-1',
        brandId: 'brand-1',
        reason: 'market',
        rowCount: 1,
        message: 'PostgREST request failed',
      });
      expect(payload).to.not.have.property('detailDropped');
    });

    it('retries a failed multi-row batch when only one row carries a detail key', async () => {
      const rpc = sinon.stub();
      rpc.onCall(0).resolves({ data: null, error: { message: 'invalid detail' } });
      rpc.onCall(1).resolves({ data: { inserted: 2, duplicates: 0 }, error: null });
      const postgrestClient = { rpc };
      const rows = [
        {
          brand_id: 'b', reason: 'prompt', prompt_count: 1, semrush_prompt_id: 'q1',
        },
        {
          brand_id: 'b', reason: 'prompt', prompt_count: 1, semrush_prompt_id: 'q2', detail: { removal_reason: 'OTHER' },
        },
      ];

      const result = await recordPromptDeletions(postgrestClient, rows, log);

      expect(result).to.deep.equal({ inserted: 2, duplicates: 0 });
      expect(rpc).to.have.been.calledTwice;
      expect(rpc.secondCall.args[1].p_rows).to.deep.equal([
        {
          brand_id: 'b', reason: 'prompt', prompt_count: 1, semrush_prompt_id: 'q1',
        },
        {
          brand_id: 'b', reason: 'prompt', prompt_count: 1, semrush_prompt_id: 'q2',
        },
      ]);
    });
  });

  describe('countLivePrompts', () => {
    let transport;

    beforeEach(() => {
      transport = { listPromptsByTags: sinon.stub() };
    });

    it('calls listPromptsByTags with limit: 1 and returns the safe total', async () => {
      transport.listPromptsByTags.resolves({ items: [{ id: 'p1' }], total: 42 });
      const result = await countLivePrompts(transport, 'w', 'p', log, {});
      expect(result).to.equal(42);
      expect(transport.listPromptsByTags).to.have.been.calledOnceWith('w', 'p', { limit: 1 });
    });

    it('accepts a safe total of 0', async () => {
      transport.listPromptsByTags.resolves({ items: [], total: 0 });
      const result = await countLivePrompts(transport, 'w', 'p', log, {});
      expect(result).to.equal(0);
    });

    it('rejects a page-length fallback when total is missing', async () => {
      transport.listPromptsByTags.resolves({ items: [{ id: 'p1' }] });
      expect(await countLivePrompts(transport, 'w', 'p', log, {})).to.equal(null);
      expect(log.error.firstCall.args[0]).to.match(/^Serenity prompt deletion count failed /);
    });

    it('rejects a string total', async () => {
      transport.listPromptsByTags.resolves({ items: [], total: '2' });
      expect(await countLivePrompts(transport, 'w', 'p', log, {})).to.equal(null);
    });

    it('rejects a fractional total', async () => {
      transport.listPromptsByTags.resolves({ items: [], total: 2.5 });
      expect(await countLivePrompts(transport, 'w', 'p', log, {})).to.equal(null);
    });

    it('rejects a negative total', async () => {
      transport.listPromptsByTags.resolves({ items: [], total: -1 });
      expect(await countLivePrompts(transport, 'w', 'p', log, {})).to.equal(null);
    });

    it('rejects an unsafe (beyond MAX_SAFE_INTEGER) total', async () => {
      transport.listPromptsByTags.resolves({ items: [], total: Number.MAX_SAFE_INTEGER + 2 });
      expect(await countLivePrompts(transport, 'w', 'p', log, {})).to.equal(null);
    });

    it('logs and returns null when the transport call throws', async () => {
      transport.listPromptsByTags.rejects(new Error('timeout'));
      const result = await countLivePrompts(transport, 'w', 'p', log, {
        organizationId: 'org-1', brandId: 'brand-1',
      });
      expect(result).to.equal(null);
      expect(log.error).to.have.been.calledOnce;
      const [line] = log.error.firstCall.args;
      expect(line.startsWith(`${COUNT_FAILED_MESSAGE} `)).to.equal(true);
      const payload = JSON.parse(line.slice(COUNT_FAILED_MESSAGE.length + 1));
      expect(payload).to.deep.equal({
        organizationId: 'org-1', brandId: 'brand-1', workspaceId: 'w', projectId: 'p', message: 'timeout',
      });
    });

    it('redacts an upstream transport error message before logging it', async () => {
      transport.listPromptsByTags.rejects(new SerenityTransportError(
        500,
        'GET https://gw.internal/workspaces/w/projects/p/prompts?q=secret+prompt+text failed: caller-a@example.com',
      ));
      const result = await countLivePrompts(transport, 'w', 'p', log, {
        organizationId: 'org-1', brandId: 'brand-1',
      });
      expect(result).to.equal(null);
      const [line] = log.error.firstCall.args;
      expect(line).to.not.include('secret');
      expect(line).to.not.include('caller-a');
      expect(line).to.not.include('gw.internal');
      expect(JSON.parse(line.slice(COUNT_FAILED_MESSAGE.length + 1)).message)
        .to.equal('Upstream request failed');
    });

    it('does not stringify a non-Error rejection value into the log', async () => {
      // eslint-disable-next-line prefer-promise-reject-errors
      transport.listPromptsByTags.callsFake(() => Promise.reject('secret prompt text'));
      expect(await countLivePrompts(transport, 'w', 'p', log, {})).to.equal(null);
      const [line] = log.error.firstCall.args;
      expect(line).to.not.include('secret');
      expect(JSON.parse(line.slice(COUNT_FAILED_MESSAGE.length + 1)).message)
        .to.equal('unknown error');
    });

    it('exact fixed log prefixes are exported', () => {
      expect(RECORD_FAILED_MESSAGE).to.equal('Serenity prompt deletion record failed');
      expect(COUNT_FAILED_MESSAGE).to.equal('Serenity prompt deletion count failed');
      expect(DETAIL_DROPPED_MESSAGE).to.equal('Serenity prompt deletion detail dropped');
    });
  });

  describe('readPromptDeletionSummary', () => {
    const BRAND = 'd1111111-1111-4111-b111-111111111111';
    const SUMMARY = {
      total: 3500, prompt: 3400, market: 50, deactivate: 50,
    };
    const clientReturning = (result) => ({ rpc: sinon.stub().resolves(result) });

    it('reads the brand-only summary RPC and returns exactly the four counts', async () => {
      const postgrestClient = clientReturning({
        data: { ...SUMMARY, organization_id: 'o', deleted_by: 'caller' },
        error: null,
      });

      const summary = await readPromptDeletionSummary(postgrestClient, BRAND);

      expect(summary).to.deep.equal(SUMMARY);
      expect(postgrestClient.rpc.firstCall.args).to.deep.equal([
        'rpc_serenity_prompt_deletion_summary', { p_brand_id: BRAND },
      ]);
    });

    it('returns zeros as zeros', async () => {
      const zeros = {
        total: 0, prompt: 0, market: 0, deactivate: 0,
      };
      expect(await readPromptDeletionSummary(clientReturning({ data: zeros, error: null }), BRAND))
        .to.deep.equal(zeros);
    });

    it('rejects with the RPC error message when PostgREST reports an error', async () => {
      const postgrestClient = clientReturning({ data: null, error: { message: 'permission denied' } });
      await expect(readPromptDeletionSummary(postgrestClient, BRAND))
        .to.be.rejectedWith('rpc_serenity_prompt_deletion_summary failed: permission denied');
    });

    it('rejects an RPC error without a message', async () => {
      const postgrestClient = clientReturning({ data: null, error: {} });
      await expect(readPromptDeletionSummary(postgrestClient, BRAND))
        .to.be.rejectedWith('rpc_serenity_prompt_deletion_summary failed: unknown error');
    });

    [
      ['a missing field', ({ total, prompt, deactivate }) => ({ total, prompt, deactivate })],
      ['a string count', (s) => ({ ...s, total: '3500' })],
      ['a fractional count', (s) => ({ ...s, prompt: 1.5 })],
      ['a negative count', (s) => ({ ...s, deactivate: -1 })],
      ['an unsafe integer', (s) => ({ ...s, total: Number.MAX_SAFE_INTEGER + 1 })],
      ['a null count', (s) => ({ ...s, market: null })],
      ['an array-wrapped summary', (s) => [s]],
      ['a null body', () => null],
    ].forEach(([label, mutate]) => {
      it(`rejects ${label} instead of coercing it`, async () => {
        const postgrestClient = clientReturning({ data: mutate(SUMMARY), error: null });
        await expect(readPromptDeletionSummary(postgrestClient, BRAND))
          .to.be.rejectedWith('rpc_serenity_prompt_deletion_summary returned a malformed summary');
      });
    });
  });

  describe('readPromptDeletionEvents', () => {
    const BRAND = 'd1111111-1111-4111-b111-111111111111';
    const ROW = {
      event_id: '0199a000-0000-7000-8000-000000000001',
      deleted_at: '2026-10-20T14:03:11.482931Z',
      deletion_type: 'prompt',
      prompt_count: 1,
      semrush_prompt_id: 'prompt-1',
      geo_target_id: 2840,
      language_code: 'en',
      caller_id: 'caller-1',
      removal_reason: 'OFF_FOCUS',
      removal_note: null,
      prompt_text: null,
    };
    const baseParams = {
      brandId: BRAND, limit: 50, asOf: '2026-11-01T00:00:00Z',
    };

    it('calls the events RPC with every snake_case argument, nulling omitted optionals', async () => {
      const postgrestClient = { rpc: sinon.stub().resolves({ data: [ROW], error: null }) };

      const rows = await readPromptDeletionEvents(postgrestClient, baseParams);

      expect(rows).to.deep.equal([ROW]);
      expect(postgrestClient.rpc.firstCall.args).to.deep.equal([
        'rpc_serenity_prompt_deletion_events',
        {
          p_brand_id: BRAND,
          p_from: null,
          p_to: null,
          p_deletion_type: null,
          p_limit: 50,
          p_before_deleted_at: null,
          p_before_id: null,
          p_as_of: '2026-11-01T00:00:00Z',
        },
      ]);
    });

    it('passes every optional field through untouched when present', async () => {
      const postgrestClient = { rpc: sinon.stub().resolves({ data: [], error: null }) };
      const params = {
        ...baseParams,
        from: '2026-01-01T00:00:00Z',
        to: '2026-02-01T00:00:00Z',
        deletionType: 'market',
        beforeDeletedAt: '2026-01-15T00:00:00Z',
        beforeId: '0199a000-0000-7000-8000-000000000002',
      };

      await readPromptDeletionEvents(postgrestClient, params);

      expect(postgrestClient.rpc.firstCall.args[1]).to.deep.equal({
        p_brand_id: BRAND,
        p_from: '2026-01-01T00:00:00Z',
        p_to: '2026-02-01T00:00:00Z',
        p_deletion_type: 'market',
        p_limit: 50,
        p_before_deleted_at: '2026-01-15T00:00:00Z',
        p_before_id: '0199a000-0000-7000-8000-000000000002',
        p_as_of: '2026-11-01T00:00:00Z',
      });
    });

    it('returns an empty array rather than null/non-array data', async () => {
      const postgrestClient = { rpc: sinon.stub().resolves({ data: null, error: null }) };
      expect(await readPromptDeletionEvents(postgrestClient, baseParams)).to.deep.equal([]);
    });

    it('throws a sanitized ErrorWithStatusCode(500) and never the raw PostgREST message', async () => {
      const postgrestClient = {
        rpc: sinon.stub().resolves({
          data: null,
          error: { message: 'relation serenity_prompt_deletion contains note "secret note text"' },
        }),
      };

      let caught;
      try {
        await readPromptDeletionEvents(postgrestClient, baseParams);
      } catch (e) {
        caught = e;
      }

      expect(caught).to.be.instanceOf(ErrorWithStatusCode);
      expect(caught.status).to.equal(500);
      expect(caught.message).to.equal(READ_FAILED_MESSAGE);
      expect(caught.message).to.not.include('secret note');
    });

    it('maps a Semrush-style upstream 401/403 to its fixed upstream message, still never the raw one', async () => {
      const postgrestClient = {
        rpc: sinon.stub().resolves({ error: new SerenityTransportError(403, 'secret-actor denied') }),
      };

      let caught;
      try {
        await readPromptDeletionEvents(postgrestClient, baseParams);
      } catch (e) {
        caught = e;
      }

      expect(caught.message).to.equal('Upstream authorization failed');
      expect(caught.message).to.not.include('secret-actor');
    });
  });

  describe('readDeletedPrompts', () => {
    const BRAND = 'd1111111-1111-4111-b111-111111111111';
    const ROW = {
      event_id: '0199a000-0000-7000-8000-000000000003',
      deleted_at: '2026-10-20T14:03:11.482931Z',
      deletion_type: 'prompt',
      prompt_count: 1,
      semrush_prompt_id: 'prompt-1',
      geo_target_id: 2840,
      language_code: 'en',
      caller_id: null,
      removal_reason: null,
      removal_note: null,
      prompt_text: 'What is the best photo editing software for portraits?',
    };
    const baseParams = {
      brandId: BRAND, limit: 50, asOf: '2026-11-01T00:00:00Z',
    };

    it('calls the prompts RPC with no deletionType argument at all', async () => {
      const postgrestClient = { rpc: sinon.stub().resolves({ data: [ROW], error: null }) };

      const rows = await readDeletedPrompts(postgrestClient, baseParams);

      expect(rows).to.deep.equal([ROW]);
      const [fn, args] = postgrestClient.rpc.firstCall.args;
      expect(fn).to.equal('rpc_serenity_prompt_deletion_prompts');
      expect(args).to.deep.equal({
        p_brand_id: BRAND,
        p_from: null,
        p_to: null,
        p_limit: 50,
        p_before_deleted_at: null,
        p_before_id: null,
        p_as_of: '2026-11-01T00:00:00Z',
      });
      expect(args).to.not.have.property('p_deletion_type');
    });

    it('returns an empty array rather than null/non-array data', async () => {
      const postgrestClient = { rpc: sinon.stub().resolves({ data: undefined, error: null }) };
      expect(await readDeletedPrompts(postgrestClient, baseParams)).to.deep.equal([]);
    });

    it('throws a sanitized ErrorWithStatusCode(500) and never the raw PostgREST message', async () => {
      const postgrestClient = {
        rpc: sinon.stub().resolves({
          data: null,
          error: { message: 'duplicate key value violates "secret prompt text here"' },
        }),
      };

      let caught;
      try {
        await readDeletedPrompts(postgrestClient, baseParams);
      } catch (e) {
        caught = e;
      }

      expect(caught).to.be.instanceOf(ErrorWithStatusCode);
      expect(caught.status).to.equal(500);
      expect(caught.message).to.equal(READ_FAILED_MESSAGE);
      expect(caught.message).to.not.include('secret prompt text');
    });
  });
});
