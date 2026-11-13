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
import nock from 'nock';
import { gzipSync } from 'node:zlib';
import {
  CLAIMS_METADATA_ELEMENT_ID, createClaimsMetadataCache,
} from '../../../src/support/elements/claims-metadata-cache.js';
import { ElementsTransportError } from '../../../src/support/elements/errors.js';

const PARENT = '00000000-0000-4000-8000-000000000001';
const WORKSPACE = '00000000-0000-4000-8000-000000000002';
const PROJECT = '00000000-0000-4000-8000-000000000003';
const OTHER = '00000000-0000-4000-8000-000000000004';
const HOUR = 60 * 60 * 1000;

describe('Brand Claims project metadata cache', () => {
  let sandbox;
  let time;
  let env;
  let s3;
  let fetchMetadata;
  let memory;
  let log;
  let row;
  let stored;
  let selector;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    time = Date.parse('2026-11-13T13:00:00Z');
    env = {
      S3_BUCKET_NAME: 'test-bucket',
      SEMRUSH_PROMPT_USAGE_WORKSPACE_ID: '00817fcf-9fd0-4723-837b-34c0ff43620b',
      SEMRUSH_ENTERPRISE_CLIENT_ID: 'test-client',
      SEMRUSH_ENTERPRISE_CLIENT_SECRET: 'test-secret',
    };
    row = {
      customer: 'Test customer',
      customer_ws_id: PARENT,
      workspace: 'Test workspace',
      workspace_id: WORKSPACE,
      project: 'Test project',
      project_id: PROJECT,
      is_live: 'true',
      latest_execution_day: '2026-11-13T00:00:00Z',
      prompts: 1,
      prompt_executions: 1,
      prompt_units: 1,
    };
    stored = undefined;
    s3 = {
      send: sandbox.stub().callsFake(async (command) => {
        if (command.constructor.name === 'PutObjectCommand') {
          stored = command.input.Body;
          return {};
        }
        if (stored === undefined) {
          throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
        }
        return {
          Body: { transformToWebStream: () => new Response(stored).body },
        };
      }),
    };
    fetchMetadata = sandbox.stub().callsFake(async () => ({ blocks: { data: [row] } }));
    memory = new Map();
    log = { error: sandbox.stub(), info: sandbox.stub(), warn: sandbox.stub() };
    selector = { parentWorkspaceId: PARENT, workspaceId: WORKSPACE, projectIds: [PROJECT] };
  });

  afterEach(() => {
    nock.cleanAll();
    sandbox.restore();
  });

  function cache() {
    return createClaimsMetadataCache({
      env, s3, fetchMetadata, memory, log, now: () => time,
    });
  }

  it('fetches once, indexes by project, and retains provider freshness through warm and S3 reads', async () => {
    const first = await cache().get(selector);
    expect(first).to.deep.equal({
      projects: [{ projectId: PROJECT, date: '2026-11-13' }],
      fetchedAt: '2026-11-13T13:00:00.000Z',
      freshUntil: '2026-11-13T15:00:00.000Z',
    });
    expect(await cache().get(selector)).to.deep.equal(first);
    expect(s3.send).to.have.been.calledTwice;
    time += 5 * 60 * 1000;
    expect(await cache().get(selector)).to.deep.equal(first);
    expect(s3.send).to.have.been.calledThrice;
    memory.clear();
    expect(await cache().get(selector)).to.deep.equal(first);
    expect(fetchMetadata).to.have.been.calledOnce;
    time = Date.parse(first.freshUntil);
    const refreshed = await cache().get(selector);
    expect(fetchMetadata).to.have.been.calledTwice;
    expect(refreshed.fetchedAt).to.equal(new Date(time).toISOString());
  });

  it('coalesces overlapping refreshes within a warm Lambda', async () => {
    const results = await Promise.all([cache().get(selector), cache().get(selector)]);
    expect(results[0]).to.deep.equal(results[1]);
    expect(fetchMetadata).to.have.been.calledOnce;
  });

  it('coalesces rejected waiters and suppresses I/O for the remaining failure cooldown', async () => {
    fetchMetadata.rejects(new ElementsTransportError(429, 'private', undefined, { retryAfter: '600' }));
    const results = await Promise.allSettled([cache().get(selector), cache().get(selector)]);
    results.forEach((result) => {
      expect(result.status).to.equal('rejected');
      expect(result.reason.status).to.equal(429);
      expect(result.reason.retryAfter).to.equal('600');
      expect(result.reason.message).not.to.include('private');
    });
    expect(fetchMetadata).to.have.been.calledOnce;
    time += 60 * 1000;
    await expect(cache().get(selector)).to.be.rejected
      .and.eventually.have.property('retryAfter', '540');
    expect(s3.send).to.have.been.calledOnce;
    expect(fetchMetadata).to.have.been.calledOnce;
    time += 540 * 1000;
    fetchMetadata.resolves({ blocks: { data: [row] } });
    expect((await cache().get(selector)).projects[0].date).to.equal('2026-11-13');
    expect(fetchMetadata).to.have.been.calledTwice;
  });

  [
    ['delta-seconds', '600', 600],
    ['HTTP-date', null, 600],
    ['fractional', '600.5', 601],
    ['scientific', '6e2', 600],
  ].forEach(([format, rawHint, seconds]) => {
    it(`preserves real Enterprise 429 cooldowns with ${format} hints`, async () => {
      const clock = sandbox.useFakeTimers({ now: time, toFake: ['Date'] });
      env.SEMRUSH_ENTERPRISE_CLIENT_ID = `claims-rate-limit-${format}`;
      const token = () => nock('https://api.semrush.com')
        .post('/apis/v4-raw/auth/v0/oauth2/access_token')
        .reply(200, { access_token: 'synthetic-token', expires_in: 3600 });
      const path = '/apis/v4-raw/entsol/pagemanager/v0'
        + `/workspaces/${env.SEMRUSH_PROMPT_USAGE_WORKSPACE_ID}/products/seo`
        + `/elements/${CLAIMS_METADATA_ELEMENT_ID}/data`;
      const hint = rawHint ?? new Date(time + seconds * 1000).toUTCString();
      const initialToken = token();
      const limited = nock('https://api.semrush.com')
        .post(path, { filters: { typed_simple: {} } })
        .reply(429, 'private provider detail', { 'Retry-After': hint });
      const realTransportCache = createClaimsMetadataCache({
        env, log, s3, memory, now: () => time,
      });
      await expect(realTransportCache.get(selector)).to.be.rejected.and.eventually.include({
        status: 429,
        retryAfter: String(seconds),
        message: 'Brand Claims metadata upstream unavailable',
      });
      expect(initialToken.isDone()).to.equal(true);
      expect(limited.isDone()).to.equal(true);
      expect(log.error).to.have.been.calledWith('Brand Claims metadata cache operation failed', {
        stage: 'provider-fetch', status: 429, source: 'upstream',
      });
      time += 60000;
      clock.setSystemTime(time);
      await expect(realTransportCache.get(selector)).to.be.rejected.and.eventually.include({
        status: 429, retryAfter: String(seconds - 60),
      });
      expect(s3.send).to.have.been.calledOnce;
      expect(stored).to.equal(undefined);
      memory.clear();
      await expect(realTransportCache.get(selector)).to.be.rejected.and.eventually.include({
        status: 429, retryAfter: String(seconds - 60),
      });
      expect(s3.send).to.have.been.calledTwice;
      expect(log.error).to.have.been.calledWith('Brand Claims metadata cache operation failed', {
        stage: 'provider-fetch', status: 429, source: 'local_cooldown',
      });
      const recoveryToken = token();
      const recovery = nock('https://api.semrush.com')
        .post(path, { filters: { typed_simple: {} } })
        .reply(200, { blocks: { data: [row] } });
      time += (seconds - 60) * 1000;
      clock.setSystemTime(time);
      expect((await realTransportCache.get(selector)).projects)
        .to.deep.equal([{ projectId: PROJECT, date: '2026-11-13' }]);
      expect(recoveryToken.isDone()).to.equal(true);
      expect(recovery.isDone()).to.equal(true);
    });
  });

  it('uses a five-minute failure cooldown without accepting invalid upstream retry hints', async () => {
    fetchMetadata.rejects(new ElementsTransportError(502, 'private', undefined, { retryAfter: '-1' }));
    await expect(cache().get(selector)).to.be.rejected
      .and.eventually.have.property('retryAfter', '300');
    time += 299000;
    await expect(cache().get(selector)).to.be.rejected
      .and.eventually.have.property('retryAfter', '1');
    expect(fetchMetadata).to.have.been.calledOnce;
    time += 1000;
    await expect(cache().get(selector)).to.be.rejected;
    expect(fetchMetadata).to.have.been.calledTwice;
  });

  it('never returns partial discovery for a missing owned project and refreshes only at expiry', async () => {
    selector.projectIds = [PROJECT, OTHER];
    await expect(cache().get(selector)).to.be.rejected
      .and.eventually.include({ status: 503, retryAfter: '7200' });
    time += 5 * 60 * 1000;
    await expect(cache().get(selector)).to.be.rejected
      .and.eventually.include({ status: 503, retryAfter: '6900' });
    expect(fetchMetadata).to.have.been.calledOnce;
    expect(s3.send).to.have.been.calledThrice;
    time += 115 * 60 * 1000;
    fetchMetadata.resolves({ blocks: { data: [row, { ...row, project_id: OTHER }] } });
    expect((await cache().get(selector)).projects).to.have.length(2);
    expect(fetchMetadata).to.have.been.calledTwice;
  });

  it('does not report absence when present projects are null but another is missing', async () => {
    row.latest_execution_day = null;
    selector.projectIds = [PROJECT, OTHER];
    await expect(cache().get(selector)).to.be.rejected
      .and.eventually.include({ status: 503, retryAfter: '7200' });
  });

  it('does not expose foreign inventory or labels and accepts owned null history', async () => {
    row.latest_execution_day = null;
    fetchMetadata.resolves({
      blocks: {
        data: [row, {
          ...row,
          project_id: OTHER,
          customer_ws_id: OTHER,
          workspace_id: OTHER,
          latest_execution_day: '2026-11-13T00:00:00Z',
        }],
      },
    });
    const result = await cache().get(selector);
    expect(result.projects).to.deep.equal([{ projectId: PROJECT, date: null }]);
    expect(JSON.stringify(result)).not.to.include('Test');
    expect(JSON.stringify(result)).not.to.include(OTHER);
  });

  it('isolates malformed and duplicate foreign projects while persisting only the compact index', async () => {
    fetchMetadata.resolves({
      blocks: { data: [row, { ...row, project_id: OTHER, prompts: 'invalid' }, { ...row, project_id: OTHER }] },
    });
    expect((await cache().get(selector)).projects).to.deep.equal([
      { projectId: PROJECT, date: '2026-11-13' },
    ]);
    const snapshot = JSON.parse(stored);
    expect(snapshot.projects).to.deep.equal([
      {
        projectId: PROJECT, parentWorkspaceId: PARENT, workspaceId: WORKSPACE, date: '2026-11-13',
      },
      { projectId: OTHER, error: 'ambiguous' },
    ]);
    expect(snapshot).not.to.have.property('blocks');
    expect(stored).not.to.include('Test');
    expect(s3.send.firstCall.args[0].input.Key).to.include('/v2/');
    memory.clear();
    expect((await cache().get(selector)).projects).to.have.length(1);
    await expect(cache().get({ ...selector, projectIds: [OTHER] })).to.be.rejected
      .and.eventually.include({ status: 502, message: 'Ambiguous Brand Claims project metadata ownership' });
    expect(fetchMetadata).to.have.been.calledOnce;
  });

  it('skips unattributable provider rows without converting them into owned data', async () => {
    fetchMetadata.resolves({ blocks: { data: [row, null, { ...row, project_id: 'invalid' }] } });
    expect((await cache().get(selector)).projects).to.have.length(1);
    expect(log.warn).to.have.been.calledWith(
      'Brand Claims metadata contains unusable projects',
      { invalidRows: 2 },
    );
    expect(stored).not.to.include('invalid');
  });

  it('refreshes expired snapshots before validating obsolete row schemas', async () => {
    stored = JSON.stringify({ fetchedAt: new Date(time - 2 * HOUR).toISOString(), projects: 'obsolete' });
    expect((await cache().get(selector)).projects).to.have.length(1);
    expect(fetchMetadata).to.have.been.calledOnce;
  });

  it('bounds cache scopes without evicting another scope when an existing scope refreshes', async () => {
    const scopes = [];
    const now = () => time;
    for (let i = 0; i < 4; i += 1) {
      scopes.push(createClaimsMetadataCache({
        env: { ...env, SEMRUSH_ENTERPRISE_CLIENT_ID: `client-${i}` },
        s3,
        fetchMetadata,
        memory,
        log,
        now,
      }));
      // eslint-disable-next-line no-await-in-loop
      await scopes[i].get(selector);
    }
    const keys = [...memory.keys()];
    time += 5 * 60 * 1000;
    await scopes[2].get(selector);
    expect([...memory.keys()]).to.deep.equal(keys);
    await cache().get(selector);
    expect(memory.size).to.equal(4);
    expect(memory.has(keys[0])).to.equal(false);
    expect(memory.has(keys[1])).to.equal(true);
  });

  it('does not let an old rejected refresh delete a newer entry', async () => {
    let rejectRefresh;
    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    fetchMetadata.callsFake(() => new Promise((resolve, reject) => {
      rejectRefresh = reject;
      signalStarted();
    }));
    const oldRequest = cache().get(selector);
    await started;
    const key = [...memory.keys()][0];
    const replacement = { failure: { status: 503, until: time + 10000 } };
    memory.set(key, replacement);
    rejectRefresh(new Error('old refresh failed'));
    await expect(oldRequest).to.be.rejectedWith('snapshot unavailable');
    expect(memory.get(key)).to.equal(replacement);
    await expect(cache().get(selector)).to.be.rejected
      .and.eventually.have.property('retryAfter', '10');
    expect(fetchMetadata).to.have.been.calledOnce;
  });

  it('does not let an old successful refresh replace a newer snapshot', async () => {
    let finishRefresh;
    let signalStarted;
    const started = new Promise((resolve) => {
      signalStarted = resolve;
    });
    fetchMetadata.callsFake(() => new Promise((resolve) => {
      finishRefresh = resolve;
      signalStarted();
    }));
    const oldRequest = cache().get(selector);
    await started;
    const key = [...memory.keys()][0];
    const replacement = {
      snapshot: {
        index: new Map([[PROJECT, {
          parentWorkspaceId: PARENT, workspaceId: WORKSPACE, date: '2026-11-14',
        }]]),
        fetchedAt: time,
        checkedAt: time,
      },
    };
    memory.set(key, replacement);
    finishRefresh({ blocks: { data: [row] } });
    expect((await oldRequest).projects[0].date).to.equal('2026-11-13');
    expect(memory.get(key)).to.equal(replacement);
    expect((await cache().get(selector)).projects[0].date).to.equal('2026-11-14');
    expect(fetchMetadata).to.have.been.calledOnce;
  });

  [
    ['foreign parent', (entry) => ({ blocks: { data: [{ ...entry, customer_ws_id: OTHER }] } })],
    ['foreign workspace', (entry) => ({ blocks: { data: [{ ...entry, workspace_id: OTHER }] } })],
    ['duplicate', (entry) => ({ blocks: { data: [entry, { ...entry }] } })],
    ['ambiguous ownership', (entry) => ({ blocks: { data: [entry, { ...entry, workspace_id: OTHER }] } })],
  ].forEach(([label, raw]) => {
    it(`rejects ${label} project ownership rather than reporting absence`, async () => {
      fetchMetadata.resolves(raw(row));
      const message = label.includes('foreign')
        ? 'Brand Claims metadata project ownership is missing or inconsistent'
        : 'Ambiguous Brand Claims project metadata ownership';
      await expect(cache().get(selector)).to.be.rejected
        .and.eventually.include({ status: 502, message });
      memory.clear();
      await expect(cache().get(selector)).to.be.rejected
        .and.eventually.include({ status: 502, message });
      expect(fetchMetadata).to.have.been.calledOnce;
    });
  });

  [
    { latest_execution_day: '2026-02-30T00:00:00Z' },
    { latest_execution_day: '2026-11-13' },
    { latest_execution_day: '2026-11-13T01:00:00Z' },
    { latest_execution_day: undefined },
    { prompt_units: -1 },
    { prompts: '1' },
    { prompt_executions: 0.1 },
    { is_live: true },
    { workspace_id: 'invalid' },
  ].forEach((patch) => {
    it(`rejects schema drift: ${JSON.stringify(patch)}`, async () => {
      Object.assign(row, patch);
      await expect(cache().get(selector)).to.be.rejected.and.eventually.include({
        status: 502, message: 'Malformed Brand Claims project metadata',
      });
      expect(s3.send).to.have.been.calledTwice;
      expect(JSON.parse(stored).projects[0]).to.deep.equal({ projectId: PROJECT, error: 'schema' });
    });
  });

  it('rejects invalid ownership selectors before any I/O', async () => {
    selector.parentWorkspaceId = WORKSPACE;
    await expect(cache().get(selector)).to.be.rejectedWith('authoritative');
    expect(s3.send).not.to.have.been.called;
    expect(fetchMetadata).not.to.have.been.called;
  });

  it('does not use a stale warm entry when S3 revalidation fails', async () => {
    await cache().get(selector);
    time += 5 * 60 * 1000;
    s3.send.rejects(new Error('S3 unavailable'));
    await expect(cache().get(selector)).to.be.rejected.and.eventually.include({
      status: 503, message: 'Brand Claims metadata snapshot unavailable', retryAfter: '300',
    });
    expect(fetchMetadata).to.have.been.calledOnce;
  });

  it('does not turn a provider failure into absence or store a success-shaped snapshot', async () => {
    fetchMetadata.rejects(new ElementsTransportError(403, 'provider details'));
    await expect(cache().get(selector)).to.be.rejectedWith('upstream unavailable');
    expect(stored).to.equal(undefined);
    expect(log.error).to.have.been.calledOnceWithExactly('Brand Claims metadata cache operation failed', { stage: 'provider-fetch', status: 403 });
    expect(JSON.stringify(log.error.firstCall.args)).not.to.include('provider details');
  });

  it('preserves rate-limit retry metadata without the provider body', async () => {
    fetchMetadata.rejects(new ElementsTransportError(429, 'private', { private: true }, { retryAfter: '30' }));
    try {
      await cache().get(selector);
      expect.fail('Expected rate limit');
    } catch (error) {
      expect(error.status).to.equal(429);
      expect(error.retryAfter).to.equal('30');
      expect(error.body).to.equal(undefined);
    }
  });

  it('fails explicitly when persistence fails', async () => {
    s3.send.onSecondCall().rejects(new Error('write failed'));
    await expect(cache().get(selector)).to.be.rejected.and.eventually.include({
      status: 503, message: 'Brand Claims metadata snapshot unavailable', retryAfter: '300',
    });
    expect(memory.size).to.equal(1);
    expect(log.error).to.have.been.calledOnceWithExactly('Brand Claims metadata cache operation failed', { stage: 's3-write' });
  });

  ['not-json', 'null', '{}', '{"fetchedAt":"invalid"}'].forEach((body) => {
    it(`rejects corrupt persisted snapshots without refreshing: ${body}`, async () => {
      stored = body;
      await expect(cache().get(selector)).to.be.rejected.and.eventually.include({
        status: 502, message: 'Brand Claims metadata upstream unavailable', retryAfter: '300',
      });
      expect(fetchMetadata).not.to.have.been.called;
    });
  });

  it('rejects future snapshot timestamps rather than extending freshness', async () => {
    stored = JSON.stringify({
      fetchedAt: new Date(time + HOUR).toISOString(),
      projects: [{
        projectId: PROJECT, parentWorkspaceId: PARENT, workspaceId: WORKSPACE, date: '2026-11-13',
      }],
    });
    await expect(cache().get(selector)).to.be.rejected.and.eventually.include({
      status: 502, message: 'Brand Claims metadata upstream unavailable', retryAfter: '300',
    });
    expect(fetchMetadata).not.to.have.been.called;
  });

  it('bounds actual streamed S3 bytes without trusting ContentLength', async () => {
    stored = ' '.repeat(16 * 1024 * 1024 + 1);
    await expect(cache().get(selector)).to.be.rejectedWith('upstream unavailable');
    expect(fetchMetadata).not.to.have.been.called;
  });

  it('requires configured enterprise transport and S3, not DynamoDB', () => {
    delete env.SEMRUSH_ENTERPRISE_CLIENT_SECRET;
    expect(cache).to.throw('configuration');
    expect(s3.send).not.to.have.been.called;
  });

  [-1, 0, 1].forEach((delta) => {
    it(`uses Enterprise SEO transport with an exact 16 MiB decoded cap: ${delta} bytes`, async () => {
      const token = nock('https://api.semrush.com')
        .post('/apis/v4-raw/auth/v0/oauth2/access_token', (body) => (
          new URLSearchParams(body).get('scope') === 'enterprise.element-data.read'
        ))
        .reply(200, { access_token: 'synthetic-token', expires_in: 3600, token_type: 'bearer' });
      const envelope = { blocks: { data: [row] }, padding: '' };
      const maxBytes = 16 * 1024 * 1024;
      envelope.padding = 'x'.repeat(maxBytes + delta - Buffer.byteLength(JSON.stringify(envelope)));
      const body = JSON.stringify(envelope);
      expect(Buffer.byteLength(body)).to.equal(maxBytes + delta);
      const data = nock('https://api.semrush.com', {
        reqheaders: { authorization: 'Bearer synthetic-token' },
      }).post(
        '/apis/v4-raw/entsol/pagemanager/v0'
          + `/workspaces/${env.SEMRUSH_PROMPT_USAGE_WORKSPACE_ID}/products/seo`
          + `/elements/${CLAIMS_METADATA_ELEMENT_ID}/data`,
        { filters: { typed_simple: {} } },
      ).reply(200, gzipSync(body), { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      const realTransportCache = createClaimsMetadataCache({
        env, log, s3, memory, now: () => time,
      });
      if (delta <= 0) {
        const result = await realTransportCache.get(selector);
        expect(result.projects).to.deep.equal([{ projectId: PROJECT, date: '2026-11-13' }]);
      } else {
        await expect(realTransportCache.get(selector)).to.be.rejectedWith('upstream unavailable');
        expect(stored).to.equal(undefined);
      }
      expect(token.isDone()).to.equal(true);
      expect(data.isDone()).to.equal(true);
    });
  });
});
