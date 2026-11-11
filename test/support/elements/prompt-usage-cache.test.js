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

import { rejects } from 'node:assert/strict';
import { expect } from 'chai';
import sinon from 'sinon';
import esmock from 'esmock';
import {
  createPromptUsageCache, validatePromptUsage, PromptUsagePendingError,
} from '../../../src/support/elements/prompt-usage-cache.js';
import { ElementsTransportError } from '../../../src/support/elements/errors.js';

const PARENT = 'parent';
const EXECUTION_WORKSPACE = '00817fcf-9fd0-4723-837b-34c0ff43620b';
const ROW = {
  customer_ws_id: PARENT,
  workspace_id: 'brand-workspace',
  workspace: 'Brand',
  latest_execution_day: '2026-10-27T00:00:00Z',
  projects: 2,
  source_prompts: 12,
  origin_ai: 4,
  origin_human: 8,
  origin_other: 0,
  src_ai_onboarding: 0,
  src_base_url: 0,
  src_citation_attempt: 0,
  src_config: 12,
  src_drs: 0,
  src_flow: 0,
  src_gsc: 0,
  src_other: 0,
  src_semrush: 0,
  src_synthetic_personas: 0,
};
const raw = (rows = [ROW]) => ({ blocks: { data: rows } });
const OTHER_ROW = { ...ROW, customer_ws_id: 'other-parent', workspace_id: 'other-brand' };
const conditional = () => Object.assign(new Error('condition failed'), {
  name: 'ConditionalCheckFailedException',
});

describe('shared prompt usage cache', () => {
  let time;
  let records;
  let objects;
  let dynamo;
  let s3;
  let upstream;
  let log;
  let options;
  let sequence;

  beforeEach(() => {
    time = Date.parse('2026-10-28T00:00:00Z');
    records = new Map();
    objects = new Map();
    sequence = 0;
    log = { info: sinon.stub(), error: sinon.stub() };
    upstream = sinon.stub().resolves(raw());
    dynamo = {
      send: sinon.spy(async (command) => {
        const { input } = command;
        const key = input.Key.pk.S;
        const item = records.get(key) ?? {};
        if (command.constructor.name === 'GetItemCommand') {
          expect(input.ConsistentRead).to.equal(true);
          return { Item: structuredClone(item) };
        }
        const values = input.ExpressionAttributeValues;
        const val = (name) => Number(values[name]?.N ?? 0);
        const existing = (name) => Number(item[name]?.N ?? 0);
        if (input.UpdateExpression.includes('leaseUntil = :lease')) {
          if (existing('leaseUntil') > val(':now') || existing('retryAt') > val(':now')
            || (existing('freshUntil') > val(':now') && existing('fetchedAt') >= val(':minimum'))) {
            throw conditional();
          }
          records.set(key, {
            ...item, owner: values[':owner'], leaseUntil: values[':lease'],
          });
        } else {
          if (item.owner?.S !== values[':owner'].S
            || (values[':snapshot'] && existing('leaseUntil') <= val(':now'))) {
            throw conditional();
          }
          const next = { ...item };
          delete next.owner;
          delete next.leaseUntil;
          if (values[':snapshot']) {
            Object.assign(next, {
              snapshot: values[':snapshot'],
              fetchedAt: values[':fetched'],
              freshUntil: values[':fresh'],
            });
            delete next.retryAt;
          } else {
            next.retryAt = values[':retry'];
          }
          records.set(key, next);
        }
        return {};
      }),
    };
    s3 = {
      send: sinon.spy(async (command) => {
        expect(command.input.Bucket).to.equal(options.env.S3_BUCKET_NAME);
        const { Key: key, Body: body } = command.input;
        if (command.constructor.name === 'PutObjectCommand') {
          objects.set(key, body);
          return {};
        }
        const content = objects.get(key);
        if (content === undefined) {
          throw Object.assign(new Error('missing snapshot'), { name: 'NoSuchKey' });
        }
        return {
          ContentLength: Buffer.byteLength(content),
          Body: { transformToString: async () => content },
        };
      }),
    };
    options = {
      env: {
        SEMRUSH_PROMPT_USAGE_CACHE_TABLE: 'cache',
        S3_BUCKET_NAME: 'bucket',
        SEMRUSH_PROMPT_USAGE_WORKSPACE_ID: EXECUTION_WORKSPACE,
        SEMRUSH_ENTERPRISE_CLIENT_ID: 'client',
        SEMRUSH_ENTERPRISE_CLIENT_SECRET: 'secret',
      },
      dynamo,
      s3,
      now: () => time,
      uuid: () => {
        sequence += 1;
        return `owner-${sequence}`;
      },
      sleep: async () => { time += 200; },
      fetchUsage: upstream,
      log,
    };
  });

  it('fetches once across independent instances and returns the persisted snapshot', async () => {
    options.env.S3_BUCKET_NAME = 'configured-importer-bucket';
    const first = await createPromptUsageCache(options).get(PARENT);
    const second = await createPromptUsageCache(options).get(PARENT);
    expect(second).to.deep.equal(first);
    expect(first.data).to.deep.equal([ROW]);
    expect(upstream.callCount).to.equal(1);
    expect([...records.keys()].join('')).not.to.contain('secret');
    const publication = dynamo.send.getCalls()
      .find(({ args }) => args[0].input.ExpressionAttributeValues?.[':snapshot']).args[0].input;
    expect(publication.UpdateExpression).to.include('SET #snapshot = :snapshot');
    expect(publication.ExpressionAttributeNames).to.include({ '#snapshot': 'snapshot' });
  });

  it('requires S3_BUCKET_NAME before accessing the cache', () => {
    delete options.env.S3_BUCKET_NAME;
    expect(() => createPromptUsageCache(options))
      .to.throw('S3_BUCKET_NAME')
      .with.property('status', 503);
    expect(dynamo.send.called).to.equal(false);
    expect(s3.send.called).to.equal(false);
    expect(upstream.called).to.equal(false);
  });

  it('deduplicates 100 simultaneous cold-cache requests across Lambda instances', async () => {
    options.sleep = () => new Promise((resolve) => {
      setTimeout(resolve, 1);
    });
    const snapshots = await Promise.all(Array.from({ length: 100 }, () => (
      createPromptUsageCache(options).get(PARENT)
    )));
    expect(snapshots.every((snapshot) => snapshot.data[0].source_prompts === 12)).to.equal(true);
    expect(upstream.callCount).to.equal(1);
  });

  it('refreshes an expired snapshot once', async () => {
    await createPromptUsageCache(options).get(PARENT);
    time += 24 * 60 * 60 * 1000;
    await createPromptUsageCache(options).get(PARENT);
    expect(upstream.callCount).to.equal(2);
  });

  it('deduplicates recurring daily spikes, including simultaneous expiration', async () => {
    upstream.resolves(raw([ROW, OTHER_ROW]));
    options.sleep = () => new Promise((resolve) => {
      setTimeout(resolve, 1);
    });
    const fetchSnapshot = (_, index) => createPromptUsageCache(options)
      .get(index % 2 ? PARENT : 'other-parent');
    for (let day = 0; day < 3; day += 1) {
      // eslint-disable-next-line no-await-in-loop -- each day starts after the prior refresh
      const snapshots = await Promise.all(Array.from({ length: 100 }, fetchSnapshot));
      snapshots.forEach((snapshot, index) => {
        expect(snapshot.data).to.deep.equal([index % 2 ? ROW : OTHER_ROW]);
      });
      expect(upstream.callCount).to.equal(day + 1);
      time += 24 * 60 * 60 * 1000;
    }
  });

  it('refreshes snapshots fetched before the requested Monday', async () => {
    await createPromptUsageCache(options).get(PARENT);
    time += 2000;
    await createPromptUsageCache(options).get(PARENT, { minimumFetchedAt: time - 1000 });
    expect(upstream.callCount).to.equal(2);
  });

  it('times out contenders without bypassing a live lease', async () => {
    upstream.callsFake(async () => {
      await rejects(createPromptUsageCache(options).get(PARENT), PromptUsagePendingError);
      return raw();
    });
    await createPromptUsageCache(options).get(PARENT);
    expect(upstream.callCount).to.equal(1);
  });

  it('allows takeover after a crash but fences out the obsolete publisher', async () => {
    upstream.onFirstCall().callsFake(async () => {
      time += 61000;
      upstream.onSecondCall().resolves(raw([{ ...ROW, source_prompts: 15 }]));
      await createPromptUsageCache(options).get(PARENT);
      return raw();
    });
    await rejects(createPromptUsageCache(options).get(PARENT), PromptUsagePendingError);
    const snapshot = await createPromptUsageCache(options).get(PARENT);
    expect(snapshot.data[0].source_prompts).to.equal(15);
  });

  it('shares retry cooldown after failure and never caches failures as empty data', async () => {
    upstream.rejects(Object.assign(new Error('limited'), { retryAfter: '60' }));
    await rejects(createPromptUsageCache(options).get(PARENT), { message: 'limited' });
    await rejects(createPromptUsageCache(options).get(PARENT), {
      constructor: PromptUsagePendingError, retryAfter: '60',
    });
    expect(upstream.callCount).to.equal(1);
    expect(objects.size).to.equal(0);
  });

  it('fetches once for all customers and filters both refreshed and cached responses', async () => {
    upstream.resolves(raw([ROW, OTHER_ROW]));
    const first = await createPromptUsageCache(options).get(PARENT);
    const second = await createPromptUsageCache(options).get('other-parent');
    const missing = await createPromptUsageCache(options).get('unknown-parent');
    expect(first.data).to.deep.equal([ROW]);
    expect(second.data).to.deep.equal([OTHER_ROW]);
    expect(missing.data).to.deep.equal([]);
    expect(second.fetchedAt).to.equal(first.fetchedAt);
    expect(first.freshUntil).to.equal(missing.freshUntil);
    expect(records.size).to.equal(1);
    expect(JSON.parse([...objects.values()][0]).blocks.data).to.deep.equal([ROW, OTHER_ROW]);
    expect(upstream.callCount).to.equal(1);
    expect(upstream.firstCall.args).to.deep.equal([]);
  });

  it('does not expose other customers when they trigger the refresh first', async () => {
    upstream.resolves(raw([ROW, OTHER_ROW]));
    const first = await createPromptUsageCache(options).get('other-parent');
    const second = await createPromptUsageCache(options).get(PARENT);
    expect(first.data).to.deep.equal([OTHER_ROW]);
    expect(second.data).to.deep.equal([ROW]);
    expect(upstream.callCount).to.equal(1);
  });

  it('separates snapshots for different configured execution workspaces', async () => {
    await createPromptUsageCache(options).get(PARENT);
    await createPromptUsageCache({
      ...options, env: { ...options.env, SEMRUSH_PROMPT_USAGE_WORKSPACE_ID: 'other-execution-context' },
    }).get(PARENT);
    expect(upstream.callCount).to.equal(2);
  });

  it('isolates OAuth principals and reuses fresh data across secret rotation', async () => {
    await createPromptUsageCache(options).get(PARENT);
    await createPromptUsageCache({
      ...options, env: { ...options.env, SEMRUSH_ENTERPRISE_CLIENT_SECRET: 'rotated-secret' },
    }).get(PARENT);
    expect(upstream.callCount).to.equal(1);
    await createPromptUsageCache({
      ...options, env: { ...options.env, SEMRUSH_ENTERPRISE_CLIENT_ID: 'other-client' },
    }).get(PARENT);
    expect(upstream.callCount).to.equal(2);
    expect([...records.keys()].every((key) => key.startsWith('semrush/prompt-usage/v2/'))).to.equal(true);
    expect([...records.keys()].join('')).not.to.contain('secret');
  });

  ['SEMRUSH_ENTERPRISE_CLIENT_ID', 'SEMRUSH_ENTERPRISE_CLIENT_SECRET'].forEach((key) => {
    it(`rejects missing ${key} even with a fresh snapshot and a retired key`, async () => {
      await createPromptUsageCache(options).get(PARENT);
      options.env.SEMRUSH_ADMIN_ELEMENT_API_KEY = 'retired-key';
      options.env[key] = ' ';
      expect(() => createPromptUsageCache(options)).to.throw().with.property('status', 503);
      expect(upstream.callCount).to.equal(1);
    });
  });

  it('requires an explicitly configured execution workspace rather than a customer fallback', () => {
    delete options.env.SEMRUSH_PROMPT_USAGE_WORKSPACE_ID;
    expect(() => createPromptUsageCache(options)).to.throw(/execution workspace/);
    expect(upstream.callCount).to.equal(0);
  });

  it('shares an upstream Retry-After cooldown across customers', async () => {
    upstream.rejects(Object.assign(new Error('limited'), { retryAfter: '60' }));
    await rejects(createPromptUsageCache(options).get(PARENT), { message: 'limited' });
    time += 2000;
    await rejects(createPromptUsageCache(options).get('other-parent'), {
      constructor: PromptUsagePendingError, retryAfter: '58',
    });
    expect(upstream.callCount).to.equal(1);
  });

  [401, 403, 404].forEach((status) => {
    it(`does not expose upstream ${status} as caller auth failure or successful absence`, async () => {
      upstream.rejects(new ElementsTransportError(status, 'upstream failed'));
      await rejects(createPromptUsageCache(options).get(PARENT), {
        status: status === 404 ? 502 : 503,
      });
    });
  });

  it('uses the SEO machine transport and exact payload once with bounded timeout and no retries', async () => {
    const fetchElement = sinon.stub().resolves(raw());
    const transport = sinon.stub().returns({ fetchElement });
    const module = await esmock('../../../src/support/elements/prompt-usage-cache.js', {
      '../../../src/support/elements/elements-transport.js': {
        createElementsTransport: transport,
      },
    });
    delete options.fetchUsage;
    await module.createPromptUsageCache(options).get(PARENT);
    expect(transport.firstCall.args[0]).to.include({
      product: 'seo', isS2SConsumer: true, maxRetries: 0,
    });
    expect(fetchElement.firstCall.args).to.deep.equal([
      EXECUTION_WORKSPACE, '919badf7-4e58-4f65-af8f-1c829c0a29d6',
      { filters: { typed_simple: {} } },
      {
        timeoutMs: 20000,
        maxRetries: 0,
        maxResponseBytes: 5 * 1024 * 1024,
        redactWorkspaceInErrors: true,
      },
    ]);
  });

  it('does not fetch upstream when DynamoDB fails', async () => {
    dynamo.send = sinon.stub().rejects(new Error('DynamoDB unavailable'));
    await rejects(createPromptUsageCache(options).get(PARENT), { message: 'DynamoDB unavailable' });
    expect(upstream.callCount).to.equal(0);
  });

  it('does not refetch when S3 is unavailable for a fresh snapshot', async () => {
    await createPromptUsageCache(options).get(PARENT);
    s3.send = sinon.stub().rejects(new Error('S3 unavailable'));
    await rejects(createPromptUsageCache(options).get(PARENT), { message: 'S3 unavailable' });
    expect(upstream.callCount).to.equal(1);
  });

  [
    { ...ROW, customer_ws_id: '' },
    { ...ROW, source_prompts: -1 },
    { ...ROW, projects: 0.5 },
    { ...ROW, latest_execution_day: '2026-02-30T00:00:00Z' },
    { ...ROW, latest_execution_day: undefined },
  ].forEach((row, index) => {
    it(`rejects malformed global snapshot rows (${index})`, () => {
      expect(() => validatePromptUsage(raw([row]))).to.throw();
    });
  });

  it('accepts empty results and null execution dates, but rejects duplicate workspaces', () => {
    expect(validatePromptUsage(raw([]))).to.deep.equal([]);
    expect(validatePromptUsage(raw([{ ...ROW, latest_execution_day: null }])))
      .to.have.length(1);
    expect(() => validatePromptUsage(raw([ROW, ROW]))).to.throw();
  });
});
