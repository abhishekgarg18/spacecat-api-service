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
import { GetObjectCommand } from '@aws-sdk/client-s3';
import {
  experimentPrefixes, readWindowInsights, readAnalysisTable, ANALYSIS_TABLE_MAX_BYTES,
} from '../../../src/support/geo-experiment-report/tables.js';

describe('geo experiment report tables', () => {
  let sandbox;
  let context;
  let send;
  let input;
  let tableInput;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    send = sandbox.stub().resolves({ Body: { transformToString: async () => '{"rows":[]}' } });
    context = {
      env: { S3_MYSTIQUE_BUCKET: 'assets' },
      s3: { s3Client: { send }, GetObjectCommand },
      log: { warn: sandbox.stub(), info: sandbox.stub(), error: sandbox.stub() },
    };
    input = { siteId: 'site', geoExperimentId: 'exp', entry: { location: 'geo-experiments/exp/insights.json' } };
    tableInput = {
      geoExperimentId: 'exp', label: 'URL table', analysis: { rawDataUrl: 's3://assets/geo-experiments/exp/table.json' },
    };
  });
  afterEach(() => sandbox.restore());

  it('defines both insights prefixes and reads either with the configured bucket', async () => {
    expect(experimentPrefixes('site', 'exp')).to.deep.equal({
      experimentPrefix: 'geo-experiments/exp/',
      insightsPrefixes: ['geo-experiments/exp/', 'geo-experiments/site/exp-insights/'],
    });
    await Promise.all(['geo-experiments/exp/insights.json', 'geo-experiments/site/exp-insights/result.json'].map(async (location) => {
      expect(await readWindowInsights(context, { ...input, entry: { location } }))
        .to.deep.equal({ status: 'ok', insights: { rows: [] } });
      expect(send.args.some(([command]) => command.input.Bucket === 'assets'
        && command.input.Key === location)).to.equal(true);
    }));
  });

  it('does not read without a bucket or entry', async () => {
    expect(await readWindowInsights(context, { ...input, entry: null })).to.deep.equal({ status: 'not_found' });
    delete context.env.S3_MYSTIQUE_BUCKET;
    expect(await readWindowInsights(context, input)).to.deep.equal({ status: 'not_found' });
    sinon.assert.notCalled(send);
  });

  it('rejects locations outside either experiment namespace', async () => {
    await Promise.all(['geo-experiments/other/result.json', 'geo-experiments/site/other-insights/result.json'].map(async (location) => {
      expect(await readWindowInsights(context, { ...input, entry: { location } }))
        .to.deep.equal({ status: 'not_found' });
    }));
    sinon.assert.notCalled(send);
    sinon.assert.calledTwice(context.log.warn);
  });

  it('distinguishes missing insights from storage failures', async () => {
    send.rejects(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));
    expect(await readWindowInsights(context, input)).to.deep.equal({ status: 'not_found' });
    sinon.assert.calledOnce(context.log.info);
    send.rejects(new Error('denied'));
    expect(await readWindowInsights(context, input)).to.deep.equal({ status: 'error' });
    sinon.assert.calledOnce(context.log.error);
  });

  it('rejects absent and untrusted detail table locations before storage access', async () => {
    await Promise.all([undefined, {}, { rawDataUrl: '' }].map(async (analysis) => {
      expect(await readAnalysisTable(context, { ...tableInput, analysis })).to.deep.equal({ reason: 'no_table' });
    }));
    await Promise.all(['https://assets/table.json', 's3://other/geo-experiments/exp/t.json', 's3://assets/geo-experiments/other/t.json'].map(async (rawDataUrl) => {
      expect(await readAnalysisTable(context, { ...tableInput, analysis: { rawDataUrl } }))
        .to.deep.equal({ reason: 'table_location_rejected' });
    }));
    sinon.assert.notCalled(send);
    sinon.assert.calledThrice(context.log.warn);
  });

  it('reads and parses a valid table through the injected S3 client', async () => {
    expect(await readAnalysisTable(context, tableInput)).to.deep.equal({ table: { rows: [] } });
    sinon.assert.calledOnce(send);
    expect(send.firstCall.args[0].input).to.deep.equal({
      Bucket: 'assets', Key: 'geo-experiments/exp/table.json',
    });
  });

  it('reports missing, invalid JSON, and other table failures separately', async () => {
    send.rejects(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));
    expect(await readAnalysisTable(context, tableInput)).to.deep.equal({ reason: 'table_missing' });
    send.resolves({ Body: { transformToString: async () => 'not JSON' } });
    expect(await readAnalysisTable(context, tableInput)).to.deep.equal({ reason: 'table_unreadable' });
    send.rejects(new Error('denied'));
    expect(await readAnalysisTable(context, tableInput)).to.deep.equal({ error: true });
    sinon.assert.calledTwice(context.log.warn);
    sinon.assert.calledOnce(context.log.error);
  });

  it('refuses oversized tables without consuming their bodies', async () => {
    const destroy = sandbox.stub();
    const transformToString = sandbox.stub();
    send.resolves({
      ContentLength: ANALYSIS_TABLE_MAX_BYTES + 1,
      Body: { destroy, transformToString },
    });
    expect(await readAnalysisTable(context, tableInput)).to.deep.equal({ reason: 'table_too_large' });
    sinon.assert.calledOnce(destroy);
    sinon.assert.notCalled(transformToString);
    sinon.assert.calledOnce(context.log.warn);
  });
});
