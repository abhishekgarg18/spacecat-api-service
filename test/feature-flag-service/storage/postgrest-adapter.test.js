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
import { createServer } from 'node:http';
import { expect } from 'chai';
import nock from 'nock';
import sinon from 'sinon';
import { createPostgrestAdapter } from '../../../src/feature-flag-service/storage/postgrest-adapter.js';
import { families } from '../../../src/feature-flag-service/storage/contracts.js';
import {
  snapshot, context, selection, unset, TIME,
} from '../evaluation/helpers.js';

const { cases } = JSON.parse(readFileSync(new URL(
  '../../fixtures/feature-flag-service/v1/schema-cases.json',
  import.meta.url,
), 'utf8'));
const example = (schema) => structuredClone(cases.find((v) => v.document === 'rpc'
   && v.schema === schema && v.valid).value);
const runtime = () => ({
  env: {
    POSTGREST_URL: 'http://data-svc-balanced.internal',
    POSTGREST_API_KEY: 'synthetic-only',
    AWS_ENV: 'test',
  },
});
describe('restricted writer-pinned PostgREST adapter', () => {
  let sandbox;
  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });
  afterEach(() => {
    sandbox.restore();
    nock.cleanAll();
  });
  for (const [method, f] of Object.entries(families)) {
    it(`${method} consumes the actual pooled writer HTTP boundary`, async () => {
      const req = example(`${f.rpc}Request`);
      const res = example(`${f.rpc}Response`);
      const http = nock('http://data-svc.internal').post(`/rpc/${f.rpc}`, req)
        .matchHeader('Content-Profile', 'public').matchHeader(
          'authorization',
          'Bearer synthetic-only',
        )
        .reply(200, res);
      const adapter = createPostgrestAdapter(runtime());
      expect(adapter).not.to.have.any.keys('rpc', 'from', 'client', 'fetch');
      expect(await adapter[method](req.p_request)).to.deep.equal(method === 'recordUsage' ? { recorded: true } : res);
      expect(http.isDone()).to.equal(true);
    });
  }
  for (const [option, maximum] of [['timeoutMs', 5000], ['requestBytes', 262144], ['responseBytes', 1048576]]) {
    for (const value of [0, -1, 1.5, NaN, Infinity, maximum + 1]) {
      it(`rejects invalid adapter ${option}=${String(value)} with precise code`, () => {
        expect(createPostgrestAdapter(runtime(), { [option]: maximum })).to.have.property('snapshot');
        expect(() => createPostgrestAdapter(runtime(), { [option]: value }))
          .to.throw('INVALID_REQUEST').with.property('code', 'INVALID_REQUEST');
      });
    }
  }
  it('refuses redirects without a request to an otherwise-successful off-host target', async () => {
    const followed = sandbox.spy();
    const valid = { contractVersion: '1', flags: [snapshot()] };
    const origin = nock('http://data-svc.internal').post('/rpc/rpc_fflags_snapshot')
      .reply(302, '', { location: 'http://synthetic-redirect.invalid/accepted' });
    const target = nock('http://synthetic-redirect.invalid').persist();
    target.get('/accepted').reply(200, () => {
      followed();
      return valid;
    });
    target.post('/accepted').reply(200, () => {
      followed();
      return valid;
    });
    try {
      await createPostgrestAdapter(runtime()).snapshot({ contractVersion: '1', context, flags: [selection] });
      expect.fail('must refuse redirect');
    } catch (error) {
      expect(error).to.include({ code: 'STORAGE_UNAVAILABLE', retryable: false });
    }
    expect(origin.isDone()).to.equal(true);
    expect(target.isDone()).to.equal(false);
    expect(followed).not.to.have.been.called;
  });
  it('enforces request bytes before a valid intercepted request can reach HTTP', async () => {
    const accepted = sandbox.spy();
    const request = { contractVersion: '1', context, flags: [selection] };
    const valid = { contractVersion: '1', flags: [snapshot()] };
    expect(Buffer.byteLength(JSON.stringify({ p_request: request }))).to.be.greaterThan(64);
    const http = nock('http://data-svc.internal').post('/rpc/rpc_fflags_snapshot', { p_request: request })
      .reply(200, () => {
        accepted();
        return valid;
      });
    await expect(createPostgrestAdapter(runtime(), { requestBytes: 64 }).snapshot(request))
      .to.be.rejectedWith('PAYLOAD_TOO_LARGE');
    expect(accepted).not.to.have.been.called;
    expect(http.isDone()).to.equal(false);
    expect(await createPostgrestAdapter(runtime()).snapshot(request)).to.deep.equal(valid);
    expect(accepted).to.have.been.calledOnce;
    expect(http.isDone()).to.equal(true);
  });
  it('invokes a throwing usage diagnostic then still returns recordedfalse', async () => {
    const diagnostic = sandbox.spy(() => {
      throw new Error('synthetic telemetry exception');
    });
    const http = nock('http://data-svc.internal').post('/rpc/wrpc_fflags_record_usage')
      .reply(503, 'unavailable');
    const result = await createPostgrestAdapter(runtime(), { diagnostic }).recordUsage({
      contractVersion: '1', flagIds: [snapshot().definition.flagId],
    });
    expect(result).to.deep.equal({ recorded: false });
    expect(http.isDone()).to.equal(true);
    expect(diagnostic).to.have.been.calledOnceWithExactly('fflags.usage_write_failed');
    expect(diagnostic.firstCall.exception).to.be.instanceOf(Error);
  });
  it('closes the SERVER socket on oversized headers before timeout or fixture teardown', async () => {
    const sockets = new Set();
    let closeAt;
    let response;
    let observeClose;
    const closed = new Promise((resolve) => {
      observeClose = resolve;
    });
    const server = createServer((_request, reply) => {
      response = reply;
      reply.writeHead(200, { 'content-type': 'application/json', 'content-length': '1048577' });
      reply.flushHeaders();
      // Deliberately NEVER end or write the response. Only the client may close it.
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => {
        closeAt = performance.now();
        sockets.delete(socket);
        observeClose();
      });
    });
    let waitTimer;
    try {
      await new Promise((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      const adapter = createPostgrestAdapter({
        env: {
          POSTGREST_URL: `http://127.0.0.1:${address.port}`, AWS_ENV: 'test',
        },
      }, { timeoutMs: 2000 });
      const started = performance.now();
      try {
        await adapter.snapshot({ contractVersion: '1', context, flags: [selection] });
        expect.fail('must reject declared byte overflow');
      } catch (error) {
        expect(error.code).to.equal('PAYLOAD_TOO_LARGE');
      }
      const closedBeforeTeardown = await Promise.race([
        closed.then(() => true),
        new Promise((resolve) => {
          waitTimer = setTimeout(() => resolve(false), 500);
        }),
      ]);
      expect(response.writableEnded).to.equal(false);
      expect(closedBeforeTeardown, 'client must close the server socket, not teardown').to.equal(true);
      expect(closeAt).to.be.lessThan(started + 2000);
      expect(sockets.size).to.equal(0);
    } finally {
      clearTimeout(waitTimer);
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise((resolve) => {
        server.close(resolve);
      });
    }
  });
  it('does not retry unknown mutation outcomes or expose raw transport errors', async () => {
    const req = example('wrpc_fflags_write_managedRequest').p_request;
    let attempts = 0;
    const http = nock('http://data-svc.internal').persist()
      .post('/rpc/wrpc_fflags_write_managed')
      .replyWithError('sensitive payload must not escape')
      .on('request', () => {
        attempts += 1;
      });
    try {
      await createPostgrestAdapter(runtime()).writeManaged(req);
      expect.fail('must reject');
    } catch (error) {
      expect(error.code).to.equal('STORAGE_UNAVAILABLE');
      expect(error.outcome).to.equal('unknown');
      expect(error.message).to.equal('STORAGE_UNAVAILABLE');
      expect(error).not.to.have.property('savedChoiceChanged');
      expect(error).not.to.have.property('cause');
    }
    expect(attempts).to.equal(1);
    expect(http.isDone()).to.equal(true);
    expect(nock.pendingMocks()).to.deep.equal([]);
  });
  for (const [code, expected, retryable] of [
    ['57014', 'DEADLINE_EXCEEDED', false], ['40001', 'STORAGE_UNAVAILABLE', true],
    ['40P01', 'STORAGE_UNAVAILABLE', true], ['55P03', 'STORAGE_UNAVAILABLE', true],
  ]) {
    it(`maps database ${code} without converting it to missing/false`, async () => {
      const a = createPostgrestAdapter(runtime());
      const http = nock('http://data-svc.internal').post('/rpc/rpc_fflags_snapshot')
        .reply(500, { code, message: 'do not log', details: 'do not log' });
      try {
        await a.snapshot({ contractVersion: '1', context, flags: [selection] });
        expect.fail('must reject');
      } catch (error) {
        expect(error).to.include({ code: expected, retryable });
      }
      expect(http.isDone()).to.equal(true);
    });
  }
  for (const [method, message, expected] of [
    ['createDefinition', 'GROUP_NOT_FOUND', 'GROUP_NOT_FOUND'],
    ['setPrefixPolicy', 'INVALID_CAPABILITY', 'INVALID_CAPABILITY'],
    ['createDefinition', 'GROUP_NOT_FOUND: private details', 'STORAGE_UNAVAILABLE'],
    ['setPrefixPolicy', 'INVALID_CAPABILITY extra', 'STORAGE_UNAVAILABLE'],
    ['createDefinition', 'UNRECOGNIZED_INTERNAL_MESSAGE', 'STORAGE_UNAVAILABLE'],
  ]) {
    it(`maps only the entire known 22023 constant (${message})`, async () => {
      const f = families[method];
      const request = example(`${f.rpc}Request`).p_request;
      const http = nock('http://data-svc.internal').post(`/rpc/${f.rpc}`)
        .reply(400, { code: '22023', message, details: 'must not escape' });
      try {
        await createPostgrestAdapter(runtime())[method](request);
        expect.fail('must reject');
      } catch (error) {
        expect(error).to.include({ code: expected, message: expected, retryable: false });
        expect(error).not.to.have.any.keys('details', 'cause', 'payload');
      }
      expect(http.isDone()).to.equal(true);
    });
  }
  for (const [label, res] of [
    ['partial', { contractVersion: '1' }], ['malformed', { ...snapshot(), arbitrary: true }],
  ]) {
    it(`rejects ${label} response instead of false/missing`, async () => {
      const a = createPostgrestAdapter(runtime());
      const http = nock('http://data-svc.internal').post('/rpc/rpc_fflags_snapshot').reply(
        200,
        res,
      );
      await expect(a.snapshot({ contractVersion: '1', context, flags: [selection] })).to.be.rejected;
      expect(http.isDone()).to.equal(true);
    });
  }
  it('rejects oversized otherwise-valid JSON with the exact byte-budget code', async () => {
    const valid = { contractVersion: '1', flags: [snapshot()] };
    const body = `${' '.repeat(4096)}${JSON.stringify(valid)}`;
    expect(JSON.parse(body)).to.deep.equal(valid);
    const http = nock('http://data-svc.internal').post('/rpc/rpc_fflags_snapshot')
      .reply(200, body);
    try {
      await createPostgrestAdapter(runtime(), { responseBytes: 2048 })
        .snapshot({ contractVersion: '1', context, flags: [selection] });
      expect.fail('must reject bytes, not JSON/schema');
    } catch (error) {
      expect(error.code).to.equal('PAYLOAD_TOO_LARGE');
    }
    expect(http.isDone()).to.equal(true);
  });
  it('private transport timeout aborts unacknowledged mutation and closes its server socket', async () => {
    const sockets = new Set();
    let calls = 0;
    let observeClose;
    const closed = new Promise((resolve) => {
      observeClose = resolve;
    });
    const server = createServer(() => {
      calls += 1;
    }); // No headers/acknowledgement.
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => {
        sockets.delete(socket);
        observeClose();
      });
    });
    let waitTimer;
    try {
      await new Promise((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
      });
      const address = server.address();
      const adapter = createPostgrestAdapter({
        env: {
          POSTGREST_URL: `http://127.0.0.1:${address.port}`, AWS_ENV: 'test',
        },
      }, { timeoutMs: 100 });
      try {
        await adapter.writeManaged(example('wrpc_fflags_write_managedRequest').p_request);
        expect.fail('must time out before any acknowledgement');
      } catch (error) {
        expect(error).to.include({ code: 'DEADLINE_EXCEEDED', outcome: 'unknown' });
        expect(error).not.to.have.property('savedChoiceChanged');
      }
      expect(calls).to.equal(1);
      const abortedBeforeTeardown = await Promise.race([
        closed.then(() => true),
        new Promise((resolve) => {
          waitTimer = setTimeout(() => resolve(false), 500);
        }),
      ]);
      expect(abortedBeforeTeardown).to.equal(true);
      expect(sockets.size).to.equal(0);
    } finally {
      clearTimeout(waitTimer);
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise((resolve) => {
        server.close(resolve);
      });
    }
  });
  it('fails unsupported routing closed and never sends invalid requests', async () => {
    for (const url of ['https://data-svc.internal', 'http://elsewhere.invalid',
      'http://data-svc.internal/?secret=1']) {
      expect(() => createPostgrestAdapter({ env: { POSTGREST_URL: url } })).to.throw();
    }
    const accepted = sandbox.spy();
    const http = nock('http://data-svc.internal').post('/rpc/rpc_fflags_snapshot')
      .reply(200, () => {
        accepted();
        return { contractVersion: '1', flags: [snapshot()] };
      });
    const a = createPostgrestAdapter(runtime());
    await expect(a.snapshot({
      contractVersion: '1', context, flags: [selection], extra: true,
    })).to.be.rejectedWith('INVALID_REQUEST');
    expect(accepted).not.to.have.been.called;
    expect(http.isDone()).to.equal(false);
  });
  for (const status of ['ok', 'noop']) {
    for (const state of ['set', 'unset']) {
      it(`retains ${status}/${state} acknowledged choice despite invalid snapshot`, async () => {
        const req = example('wrpc_fflags_write_choiceRequest').p_request;
        const res = example('wrpc_fflags_write_choiceResponse');
        const saved = state === 'set' ? res.slot : unset('4', TIME);
        if (state === 'unset') {
          req.command = { reset: true };
          req.condition = { kind: 'match', etag: saved.etag };
        }
        const http = nock('http://data-svc.internal').post('/rpc/wrpc_fflags_write_choice')
          .reply(200, {
            ...res,
            status,
            slot: saved,
            evaluationSnapshot: { ...res.evaluationSnapshot, extra: true },
          });
        try {
          await createPostgrestAdapter(runtime()).writeChoice(req);
          expect.fail('must reject snapshot after commit');
        } catch (error) {
          expect(error).to.include({ code: 'STORAGE_UNAVAILABLE', outcome: 'committed' });
          expect(error.savedChoice).to.deep.equal(saved);
          expect(error).to.have.property('savedChoiceChanged', status === 'ok');
          expect(error).not.to.have.any.keys('cause', 'payload', 'snapshot');
        }
        expect(http.isDone()).to.equal(true);
      });
    }
  }
  it('does not claim commit from a malformed status-only mutation response', async () => {
    const request = example('wrpc_fflags_write_choiceRequest').p_request;
    const http = nock('http://data-svc.internal').post('/rpc/wrpc_fflags_write_choice')
      .reply(200, { status: 'ok' });
    try {
      await createPostgrestAdapter(runtime()).writeChoice(request);
      expect.fail('must reject');
    } catch (error) {
      expect(error).to.include({ code: 'STORAGE_UNAVAILABLE', outcome: 'unknown' });
      expect(error).not.to.have.property('savedChoice');
      expect(error).not.to.have.property('savedChoiceChanged');
    }
    expect(http.isDone()).to.equal(true);
  });
  for (const [label, response] of [
    ['numeric-slot', {
      status: 'ok',
      slot: {
        ...example('wrpc_fflags_write_choiceResponse').slot, type: 'int', value: 1,
      },
    }],
    ['resumed-choice', { ...example('wrpc_fflags_write_choiceResponse'), status: 'resumed' }],
  ]) {
    it(`keeps malformed ${label} choice acknowledgement unknown`, async () => {
      const request = example('wrpc_fflags_write_choiceRequest').p_request;
      const http = nock('http://data-svc.internal').post('/rpc/wrpc_fflags_write_choice')
        .reply(200, response);
      try {
        await createPostgrestAdapter(runtime()).writeChoice(request);
        expect.fail('must reject');
      } catch (error) {
        expect(error).to.include({ code: 'STORAGE_UNAVAILABLE', outcome: 'unknown' });
        expect(error).not.to.have.property('savedChoice');
        expect(error).not.to.have.property('savedChoiceChanged');
      }
      expect(http.isDone()).to.equal(true);
    });
  }
  it('requires a full valid managed acknowledgement, not status alone', async () => {
    const request = example('wrpc_fflags_write_managedRequest').p_request;
    const http = nock('http://data-svc.internal').post('/rpc/wrpc_fflags_write_managed')
      .reply(200, { status: 'ok' });
    try {
      await createPostgrestAdapter(runtime()).writeManaged(request);
      expect.fail('must reject');
    } catch (error) {
      expect(error).to.include({ code: 'STORAGE_UNAVAILABLE', outcome: 'unknown' });
      expect(error).not.to.have.property('savedChoiceChanged');
    }
    expect(http.isDone()).to.equal(true);
  });
  [
    ['writeChoice', 'ok', 'set'], ['writeChoice', 'ok', 'unset'],
    ['writeChoice', 'noop', 'set'], ['writeChoice', 'noop', 'unset'],
    ['writeManaged', 'ok', 'set'],
  ].forEach(([method, status, state]) => {
    it(`preserves ${method}/${status}/${state} commit after valid ACK then caller abort`, async () => {
      const f = families[method];
      const request = example(`${f.rpc}Request`).p_request;
      const response = example(`${f.rpc}Response`);
      if (method === 'writeChoice') {
        response.status = status;
        if (state === 'unset') {
          response.slot = unset('4', TIME);
          request.command = { reset: true };
          request.condition = { kind: 'match', etag: response.slot.etag };
          response.evaluationSnapshot.slots.selfService = response.slot;
        }
      }
      const controller = new AbortController();
      const originalParse = JSON.parse;
      // Narrow side-effect seam: abort after the REAL HTTP JSON acknowledgement
      // is decoded, before the PostgREST builder delivers it to the adapter.
      sandbox.stub(JSON, 'parse').callsFake((...args) => {
        const decoded = originalParse(...args);
        if (decoded?.status === response.status && decoded?.slot?.etag === response.slot.etag) {
          controller.abort();
        }
        return decoded;
      });
      const http = nock('http://data-svc.internal').post(`/rpc/${f.rpc}`).reply(200, response);
      try {
        await createPostgrestAdapter(runtime())[method](request, { signal: controller.signal });
        expect.fail('must reject after acknowledged commit');
      } catch (error) {
        expect(error).to.include({ code: 'DEADLINE_EXCEEDED', outcome: 'committed' });
        if (method === 'writeChoice') {
          expect(error.savedChoice).to.deep.equal(response.slot);
          expect(error).to.have.property('savedChoiceChanged', status === 'ok');
        } else {
          expect(error).not.to.have.property('savedChoiceChanged');
        }
      }
      expect(http.isDone()).to.equal(true);
    });
  });
  it('reuses the same-write choice snapshot with no postcommit read or usage', async () => {
    const req = example('wrpc_fflags_write_choiceRequest').p_request;
    const res = example('wrpc_fflags_write_choiceResponse');
    const http = nock('http://data-svc.internal').post('/rpc/wrpc_fflags_write_choice').once().reply(
      200,
      res,
    );
    const usage = sandbox.spy();
    const reads = sandbox.spy();
    const usageHttp = nock('http://data-svc.internal').post('/rpc/wrpc_fflags_record_usage')
      .reply(200, () => {
        usage();
        return { status: 'ok' };
      });
    const readHttp = nock('http://data-svc.internal').post('/rpc/rpc_fflags_snapshot')
      .reply(200, () => {
        reads();
        return { contractVersion: '1', flags: [snapshot()] };
      });
    const result = await createPostgrestAdapter(runtime()).writeChoice(req);
    expect(result).to.deep.equal(res);
    expect(http.isDone()).to.equal(true);
    expect(usage).not.to.have.been.called;
    expect(reads).not.to.have.been.called;
    expect(usageHttp.isDone()).to.equal(false);
    expect(readHttp.isDone()).to.equal(false);
  });
  it('keeps usage best-effort and isolated from valid results', async () => {
    const diagnostic = sandbox.spy();
    const a = createPostgrestAdapter(runtime(), { diagnostic });
    const http = nock('http://data-svc.internal').post('/rpc/wrpc_fflags_record_usage').reply(
      503,
      'unavailable',
    );
    expect(await a.recordUsage({ contractVersion: '1', flagIds: [snapshot().definition.flagId] })).to.deep.equal({ recorded: false });
    expect(http.isDone()).to.equal(true);
    expect(diagnostic).to.have.been.calledOnceWithExactly('fflags.usage_write_failed');
  });
});
