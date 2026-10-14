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

/* eslint-disable max-len -- test fixtures and assertion messages are clearer on one line */

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { runLegs } from '../../../src/support/seo/leg-runner.js';
import { SeoError, SeoNetworkError } from '../../../src/support/seo/errors.js';
import { ElementsTransportError } from '../../../src/support/elements/errors.js';

use(chaiAsPromised);
use(sinonChai);

describe('seo leg runner', () => {
  let log;
  const ok = (block, value, extra = {}) => ({ block, run: async () => value, ...extra });
  const failing = (block, error, extra = {}) => ({
    block,
    run: async () => {
      throw error;
    },
    ...extra,
  });
  const upstream500 = () => new ElementsTransportError(500, 'POST /x failed: 500', { message: 'secret internal text' }, { method: 'POST', endpoint: '/x' });

  beforeEach(() => {
    log = { error: sinon.stub() };
  });

  it('returns each leg\'s value keyed by block, with no errors, when all succeed', async () => {
    const { values, errors } = await runLegs([ok('a', 1), ok('b', { x: 2 })], { log });
    expect(values).to.deep.equal({ a: 1, b: { x: 2 } });
    expect(errors).to.deep.equal([]);
    expect(log.error.called).to.equal(false);
  });

  it('runs the legs in parallel', async () => {
    const order = [];
    const slow = (block, ms) => ({
      block,
      run: async () => {
        order.push(`start ${block}`);
        await new Promise((resolve) => {
          setTimeout(resolve, ms);
        });
        order.push(`end ${block}`);
        return block;
      },
    });
    await runLegs([slow('a', 20), slow('b', 5)], { log });
    expect(order).to.deep.equal(['start a', 'start b', 'end b', 'end a']);
  });

  it('turns a failed leg into a null block and an errors[] entry, keeping the others (partial)', async () => {
    const { values, errors } = await runLegs([ok('a', 1), failing('b', upstream500())], { log, reqCtx: { brandId: 'br' } });
    expect(values).to.deep.equal({ a: 1, b: null });
    expect(errors).to.deep.equal([{
      block: 'b', code: 'upstreamError', status: 500, message: 'The data source request failed',
    }]);
  });

  it('never puts upstream text in errors[] and logs the scrubbed upstream error with the request context', async () => {
    const { errors } = await runLegs([ok('a', 1), failing('b', upstream500())], { log, reqCtx: { brandId: 'br' } });
    expect(JSON.stringify(errors)).to.not.include('secret');
    expect(log.error).to.have.been.calledOnce;
    const [line] = log.error.firstCall.args;
    expect(line).to.match(/^SEO upstream error \{/);
    expect(line).to.include('"brandId":"br"').and.include('"block":"b"').and.include('"status":500');
  });

  it('reports each failure with its own code and upstream status, in leg order', async () => {
    const { errors } = await runLegs([
      ok('a', 1),
      failing('b', new ElementsTransportError(404, 'x', { message: 'closest date not found' })),
      failing('c', new ElementsTransportError(504, 'Elements API POST /x timed out after 20000ms')),
      failing('d', new TypeError('unexpected shape')),
      failing('e', new SeoNetworkError(new TypeError('fetch failed'), { method: 'POST' })),
    ], { log });
    expect(errors.map((e) => [e.block, e.code, e.status])).to.deep.equal([
      ['b', 'noDataInWindow', 404], ['c', 'upstreamTimeout', null], ['d', 'internalServerError', 500], ['e', 'upstreamError', null],
    ]);
  });

  describe('classification by what the error is, not where it was raised', () => {
    const bug = () => new TypeError("Cannot read properties of undefined (reading 'label')");

    it('reports a local error in an optional leg as internalServerError (status 500), not as an upstream failure', async () => {
      const { values, errors } = await runLegs([ok('a', 1), failing('b', bug())], { log });
      expect(values).to.deep.equal({ a: 1, b: null });
      expect(errors).to.deep.equal([{
        block: 'b', code: 'internalServerError', status: 500, message: 'Internal server error',
      }]);
      expect(JSON.stringify(errors)).to.not.include('label');
    });

    it('fails the operation with a 500 internalServerError when a required leg hits a local error', async () => {
      const run = runLegs([ok('a', 1), failing('rows', bug(), { required: true })], { log });
      await expect(run).to.be.rejectedWith(SeoError).and.eventually.include({ status: 500, code: 'internalServerError' });
    });

    it('fails the operation with a 500 when every leg hits a local error', async () => {
      const run = runLegs([failing('a', bug()), failing('b', bug())], { log });
      await expect(run).to.be.rejectedWith(SeoError).and.eventually.include({ status: 500, code: 'internalServerError' });
    });

    it('logs a local error as an internal error with the raw error, not as an upstream failure', async () => {
      const error = bug();
      await runLegs([ok('a', 1), failing('b', error)], { log, reqCtx: { brandId: 'br' } });
      expect(log.error).to.have.been.calledOnce;
      const [line, logged] = log.error.firstCall.args;
      expect(line).to.match(/^SEO leg error \{/);
      expect(line).to.include('"brandId":"br"').and.include('"block":"b"').and.include('"status":500').and.include('"code":"internalServerError"');
      expect(line).to.not.include('upstream');
      expect(logged).to.equal(error);
    });

    it('logs a network failure as an upstream failure and reports upstreamError with no upstream status', async () => {
      const { errors } = await runLegs([ok('a', 1), failing('b', new SeoNetworkError(new TypeError('fetch failed'), { method: 'POST', elementId: 'el-1' }))], { log });
      expect(errors).to.deep.equal([{
        block: 'b', code: 'upstreamError', status: null, message: 'The data source request failed',
      }]);
      expect(log.error.firstCall.args[0]).to.match(/^SEO upstream error \{.*"block":"b".*"elementId":"el-1"/);
    });
  });

  it('returns the error of the FIRST leg as the operation error when every leg fails', async () => {
    const run = runLegs([
      failing('a', new ElementsTransportError(404, 'x', { message: 'closest date not found' })),
      failing('b', upstream500()),
    ], { log });
    await expect(run).to.be.rejectedWith(SeoError).and.eventually.include({ status: 404, code: 'noDataInWindow' });
  });

  it('fails the operation when a REQUIRED leg fails, even if other legs succeeded (A10)', async () => {
    const run = runLegs([
      ok('optional', 1),
      failing('rows', upstream500(), { required: true }),
      ok('other', 2),
    ], { log });
    await expect(run).to.be.rejectedWith(SeoError).and.eventually.include({ status: 502, code: 'upstreamError' });
  });

  it('returns a failure of an optional leg as a partial result next to a successful required leg', async () => {
    const { values, errors } = await runLegs([
      ok('rows', [1], { required: true }),
      failing('compareRows', upstream500()),
    ], { log });
    expect(values).to.deep.equal({ rows: [1], compareRows: null });
    expect(errors).to.have.length(1);
  });

  it('maps the response-size guard with the leg\'s size code', async () => {
    const size = new ElementsTransportError(502, 'Elements API response exceeds configured 8388608-byte limit');
    const run = runLegs([failing('rows', size, { required: true, sizeCode: 'tooManyKeywords' })], { log });
    await expect(run).to.be.rejectedWith(SeoError).and.eventually.include({ status: 413, code: 'tooManyKeywords' });
  });

  it('survives a leg that throws synchronously', async () => {
    const { errors } = await runLegs([
      ok('a', 1),
      { block: 'b', run: () => { throw new Error('sync'); } },
    ], { log });
    expect(errors[0]).to.include({ block: 'b', code: 'internalServerError' });
  });

  describe('supporting legs', () => {
    it('reports a failed supporting leg as an errors[] entry next to the measured legs that succeeded', async () => {
      const { values, errors } = await runLegs([
        ok('a', 1), ok('b', 2), failing('lookup', upstream500(), { supporting: true }),
      ], { log });
      expect(values).to.deep.equal({ a: 1, b: 2, lookup: null });
      expect(errors.map((e) => [e.block, e.code, e.status])).to.deep.equal([['lookup', 'upstreamError', 500]]);
    });

    it('does not count a supporting leg toward "every leg failed": the measured legs failing still fails the operation, with their error', async () => {
      const run = runLegs([
        failing('a', new ElementsTransportError(404, 'x', { message: 'closest date not found' })),
        failing('b', upstream500()),
        ok('lookup', true, { supporting: true }),
      ], { log });
      await expect(run).to.be.rejectedWith(SeoError).and.eventually.include({ status: 404, code: 'noDataInWindow' });
    });

    it('fails with the first MEASURED error when the supporting leg failed too (and was declared first)', async () => {
      const run = runLegs([
        failing('lookup', new ElementsTransportError(403, 'x', 'no'), { supporting: true }),
        failing('a', upstream500()),
      ], { log });
      await expect(run).to.be.rejectedWith(SeoError).and.eventually.include({ status: 502, code: 'upstreamError' });
    });

    it('is a partial result, not a failure, when the only leg is supporting and fails', async () => {
      const { errors } = await runLegs([failing('lookup', upstream500(), { supporting: true })], { log });
      expect(errors).to.have.length(1);
    });
  });

  describe('logging', () => {
    it('logs each failed leg exactly once and marks the error the operation fails with as logged', async () => {
      const run = runLegs([
        failing('rows', upstream500(), { required: true }),
        failing('other', new TypeError('boom')),
      ], { log });
      const thrown = await run.catch((e) => e);
      expect(thrown).to.be.instanceOf(SeoError);
      expect(thrown.logged).to.equal(true);
      expect(log.error).to.have.been.calledTwice;
    });

    it('carries the log-only detail of a typed error in the log line, never in errors[]', async () => {
      const shape = new SeoError(502, 'upstreamError', undefined, { detail: 'unexpected element response shape: string' });
      const { errors } = await runLegs([ok('a', 1), failing('b', shape)], { log });
      expect(log.error.firstCall.args[0]).to.include('"detail":"unexpected element response shape: string"').and.include('"block":"b"');
      expect(JSON.stringify(errors)).to.not.include('unexpected element response shape');
      const internal = new SeoError(500, 'internalServerError', undefined, { detail: 'container element' });
      await runLegs([ok('a', 1), failing('c', internal)], { log });
      expect(log.error.secondCall.args[0]).to.match(/^SEO leg error \{/).and.include('"detail":"container element"');
    });
  });

  it('is a no-op for zero legs', async () => {
    expect(await runLegs([], { log })).to.deep.equal({ values: {}, errors: [] });
  });
});
