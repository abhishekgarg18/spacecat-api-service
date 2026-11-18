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
import esmock from 'esmock';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { OaeValidationJobs } from '@adobe-aem-sites/spacecat-shared-tokowaka-client';

describe('geo experiment report sources', () => {
  let loadExperimentPrompts;
  let createBrandPresenceReaders;
  let loadHeaderInputs;
  let BrandPresenceSourceError;
  let sandbox;
  let sourceContext;
  let sheetReader;
  let scope;
  let read;
  let send;
  let getJob;
  let jobFactory;
  let context;
  let experiment;
  let input;

  before(async () => {
    ({
      loadExperimentPrompts, createBrandPresenceReaders, loadHeaderInputs, BrandPresenceSourceError,
    } = await esmock('../../../src/support/geo-experiment-report/sources.js', {
      '../../../src/support/opportunity-view/sources.js': {
        sheetContext: (...args) => sourceContext(...args),
        createSheetReader: (...args) => sheetReader(...args),
        assertSuggestionFeedScope: (...args) => scope(...args),
      },
    }));
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    sourceContext = sandbox.stub().resolves({ dataFolder: 'tenant' });
    read = sandbox.stub().resolves({ data: { rows: [] } });
    sheetReader = sandbox.stub().returns({ read });
    scope = sandbox.stub().resolves();
    send = sandbox.stub().resolves({ Body: { transformToString: async () => '[{"prompt":"Question"}]' } });
    getJob = sandbox.stub().resolves({ suggestions: [{ suggestionId: 'suggestion' }] });
    jobFactory = sandbox.stub(OaeValidationJobs, 'createFrom').returns({ getJob });
    context = {
      s3: { s3Client: { send }, s3Bucket: 'services', GetObjectCommand },
      log: { info: sandbox.stub(), warn: sandbox.stub() },
      dataAccess: {
        Suggestion: {
          allByOpportunityId: sandbox.stub().resolves([]),
          findById: sandbox.stub().resolves({ getOpportunityId: () => 'opp' }),
        },
        Opportunity: { findById: sandbox.stub().resolves({ getSiteId: () => 'site' }) },
      },
    };
    experiment = {
      getSiteId: () => 'site',
      getId: () => 'exp',
      getPromptsLocation: () => 'geo-experiments/site/custom-prompts.json',
      getOpportunityId: () => 'opp',
      getSuggestionIds: () => ['suggestion'],
      getMetadata: () => ({ oaeValidationJobs: { routing: ['old', 'latest'] } }),
    };
    input = { siteEntity: {}, site: { id: 'site' } };
  });
  afterEach(() => sandbox.restore());

  it('reads prompt arrays from the stored or default key through the injected S3 client', async () => {
    expect(await loadExperimentPrompts(context, experiment)).to.deep.equal([{ prompt: 'Question' }]);
    expect(send.firstCall.args[0].input).to.deep.equal({
      Bucket: 'services', Key: 'geo-experiments/site/custom-prompts.json',
    });
    experiment.getPromptsLocation = () => '';
    expect(await loadExperimentPrompts(context, experiment)).to.deep.equal([{ prompt: 'Question' }]);
    expect(send.lastCall.args[0].input).to.deep.equal({
      Bucket: 'services', Key: 'geo-experiments/site/exp-prompts.json',
    });
  });

  it('refuses a stored prompts location outside the site prefix without reading it', async () => {
    for (const location of ['custom/prompts.json', 'geo-experiments/other-site/p.json', 'geo-experiments/site/../x.json']) {
      experiment.getPromptsLocation = () => location;
      // eslint-disable-next-line no-await-in-loop
      expect(await loadExperimentPrompts(context, experiment), location).to.equal(null);
    }
    sinon.assert.notCalled(send);
    expect(context.log.warn.calledWithMatch(/Refusing to read the prompts of exp/)).to.equal(true);
  });

  it('returns null for nonarray prompt payloads and failed prompt reads', async () => {
    send.resolves({ Body: { transformToString: async () => '{}' } });
    expect(await loadExperimentPrompts(context, experiment)).to.equal(null);
    send.rejects(new Error('missing'));
    expect(await loadExperimentPrompts(context, experiment)).to.equal(null);
    sinon.assert.calledOnceWithMatch(context.log.info, 'missing');
  });

  it('refuses absent data folders and PG-backed Brand Presence sites', async () => {
    sourceContext.resolves(null);
    await expect(createBrandPresenceReaders(context, input))
      .to.be.rejectedWith(BrandPresenceSourceError)
      .and.eventually.have.property('reason', 'no_data');
    sourceContext.resolves({ dataFolder: 'tenant' });
    input.site.id = '9ae8877a-bbf3-407d-9adb-d6a72ce3c5e3';
    await expect(createBrandPresenceReaders(context, input))
      .to.be.rejectedWith(BrandPresenceSourceError)
      .and.eventually.have.property('reason', 'source_unavailable');
    sinon.assert.notCalled(sheetReader);
  });

  it('reads query-index pages and data-folder-relative sheet paths', async () => {
    const readers = await createBrandPresenceReaders(context, input);
    expect(await readers.readQueryIndexPage(10, 20)).to.deep.equal({ rows: [] });
    sinon.assert.calledWithExactly(read, 'query-index.json', { offset: 10, limit: 20 });
    expect(await readers.readSheetFile('/tenant/brand-presence/results.json')).to.deep.equal({ rows: [] });
    sinon.assert.calledWithExactly(read, 'brand-presence/results.json', undefined);
    sinon.assert.calledOnceWithExactly(sourceContext, context, input);
    sinon.assert.calledOnceWithExactly(sheetReader, context, { dataFolder: 'tenant' });
  });

  it('rejects paths outside the authorized folder without reading and translates noData', async () => {
    const readers = await createBrandPresenceReaders(context, input);
    for (const path of [null, '/other/file.json', '/tenant-not/file.json']) {
      expect(() => readers.readSheetFile(path)).to.throw(BrandPresenceSourceError)
        .with.property('reason', 'source_unavailable');
    }
    sinon.assert.notCalled(read);
    read.resolves({ noData: true });
    await expect(readers.readQueryIndexPage(0, 100)).to.be.rejectedWith(BrandPresenceSourceError)
      .and.eventually.have.property('reason', 'no_data');
  });

  it('loads authorized suggestion URLs and the latest routing job', async () => {
    context.dataAccess.Suggestion.allByOpportunityId.resolves([
      { getId: () => 'suggestion', getData: () => ({ url: '/a' }) },
    ]);
    expect(await loadHeaderInputs(context, { ...input, geoExperiment: experiment })).to.deep.equal({
      suggestionUrlById: new Map([['suggestion', '/a']]),
      urlsUnavailable: null,
      routingJob: { suggestions: [{ suggestionId: 'suggestion' }] },
    });
    sinon.assert.calledOnceWithExactly(scope, context, { siteId: 'site', opportunityId: 'opp' });
    sinon.assert.calledOnceWithExactly(context.dataAccess.Suggestion.allByOpportunityId, 'opp');
    sinon.assert.calledOnceWithExactly(jobFactory, context);
    sinon.assert.calledOnceWithExactly(getJob, 'latest');
  });

  it('skips missing opportunities, missing suggestions and absent routing jobs', async () => {
    experiment.getOpportunityId = () => null;
    experiment.getMetadata = () => null;
    expect(await loadHeaderInputs(context, { ...input, geoExperiment: experiment })).to.deep.equal({
      suggestionUrlById: new Map(), urlsUnavailable: null, routingJob: null,
    });
    experiment.getOpportunityId = () => 'opp';
    experiment.getSuggestionIds = () => null;
    experiment.getMetadata = () => ({});
    expect(await loadHeaderInputs(context, { ...input, geoExperiment: experiment })).to.deep.equal({
      suggestionUrlById: new Map(), urlsUnavailable: null, routingJob: null,
    });
    sinon.assert.notCalled(scope);
    sinon.assert.notCalled(jobFactory);
    sinon.assert.notCalled(context.dataAccess.Suggestion.allByOpportunityId);
  });

  it('isolates failed suggestion and routing reads', async () => {
    context.dataAccess.Suggestion.allByOpportunityId.rejects(new Error('suggestions failed'));
    getJob.rejects(new Error('routing failed'));
    expect(await loadHeaderInputs(context, { ...input, geoExperiment: experiment })).to.deep.equal({
      suggestionUrlById: new Map(),
      urlsUnavailable: { reason: 'source_unavailable' },
      routingJob: null,
    });
    sinon.assert.calledTwice(context.log.warn);
    sinon.assert.calledWithMatch(context.log.warn, 'suggestions failed');
    sinon.assert.calledWithMatch(context.log.warn, 'routing failed');
  });

  it('reads no suggestion of an opportunity that belongs to another site', async () => {
    const load = () => loadHeaderInputs(context, { site: { id: 'site' }, geoExperiment: experiment });
    context.dataAccess.Opportunity.findById.resolves({ getSiteId: () => 'other-site' });
    expect(await load()).to.deep.include({
      suggestionUrlById: new Map(), urlsUnavailable: { reason: 'source_unavailable' },
    });
    context.dataAccess.Opportunity.findById.resolves(null);
    expect(await load()).to.deep.include({
      suggestionUrlById: new Map(), urlsUnavailable: { reason: 'source_unavailable' },
    });
    sinon.assert.notCalled(scope);
    sinon.assert.notCalled(context.dataAccess.Suggestion.allByOpportunityId);
  });

  it('drops a routing job that belongs to another site', async () => {
    const load = () => loadHeaderInputs(context, { ...input, geoExperiment: experiment });
    context.dataAccess.Opportunity.findById.withArgs('opp').resolves({ getSiteId: () => 'site' });
    context.dataAccess.Suggestion.findById.resolves({ getOpportunityId: () => 'foreign-opp' });
    context.dataAccess.Opportunity.findById.withArgs('foreign-opp').resolves({ getSiteId: () => 'other-site' });
    expect((await load()).routingJob).to.equal(null);
    sinon.assert.calledWithMatch(context.log.warn, /Routing validation job latest of exp does not belong to site site/);
    context.dataAccess.Suggestion.findById.resolves(null);
    expect((await load()).routingJob).to.equal(null);
    getJob.resolves({ suggestions: [] });
    expect((await load()).routingJob).to.equal(null);
    getJob.resolves(null);
    context.log.warn.resetHistory();
    expect((await load()).routingJob).to.equal(null);
    sinon.assert.notCalled(context.log.warn);
  });

  it('does not fetch suggestions after authorization fails', async () => {
    scope.rejects(new Error('denied'));
    const result = await loadHeaderInputs(context, { ...input, geoExperiment: experiment });
    expect(result.suggestionUrlById.size).to.equal(0);
    expect(result.urlsUnavailable).to.deep.equal({ reason: 'source_unavailable' });
    sinon.assert.notCalled(context.dataAccess.Suggestion.allByOpportunityId);
    sinon.assert.calledOnce(context.log.warn);
  });

  it('reports an access denial of the suggestion URLs as not_authorized', async () => {
    const load = () => loadHeaderInputs(context, { ...input, geoExperiment: experiment });
    const denied = { reason: 'source_unavailable', detail: 'not_authorized' };
    scope.rejects(Object.assign(new Error('denied'), { sourceState: 'not-authorized' }));
    expect((await load()).urlsUnavailable).to.deep.equal(denied);
    const productDenial = new Error('no LLMO');
    productDenial.name = 'UnauthorizedProductError';
    scope.rejects(productDenial);
    expect((await load()).urlsUnavailable).to.deep.equal(denied);
    sinon.assert.notCalled(context.dataAccess.Suggestion.allByOpportunityId);
  });
});
