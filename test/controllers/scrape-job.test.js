/*
 * Copyright 2024 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { Response } from '@adobe/fetch';
import { use, expect } from 'chai';
import sinonChai from 'sinon-chai';
import chaiAsPromised from 'chai-as-promised';
import sinon, { stub } from 'sinon';
import esmock from 'esmock';

import { ScrapeJob, ScrapeUrl, Site as SiteModel } from '@adobe-aem-sites/spacecat-shared-data-access';
import ScrapeJobSchema from '@adobe-aem-sites/spacecat-shared-data-access/src/models/scrape-job/scrape-job.schema.js';
import ScrapeUrlSchema from '@adobe-aem-sites/spacecat-shared-data-access/src/models/scrape-url/scrape-url.schema.js';
import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';
import ScrapeJobController from '../../src/controllers/scrapeJob.js';
import { outboundDns, pinnedHttp } from '../../src/support/outbound-destination.js';
import * as utils from '../../src/support/utils.js';
import { ErrorWithStatusCode } from '../../src/support/utils.js';

use(sinonChai);
use(chaiAsPromised);

const PUBLIC_ANSWER = [{ address: '93.184.216.34', family: 4 }];

const authInfoWith = (profile) => new AuthInfo()
  .withType('jwt')
  .withAuthenticated(true)
  .withProfile({
    getName: () => 'Test User',
    getImsOrgId: () => 'TestOrgId',
    getImsUserId: () => 'TestUserId',
    ...profile,
  });

// An S2S consumer caller whose consumer record (fresh lookup) holds `capabilities`.
// Returns the lookup stub.
function asS2SConsumer(context, capabilities) {
  Object.assign(context.attributes, { authInfo: authInfoWith({ is_s2s_consumer: true }) });
  Object.assign(context, {
    s2sConsumer: { getClientId: () => 'client-1', getImsOrgId: () => 'AAA111111111111111111111@AdobeOrg' },
  });
  const findByClientIdAndImsOrgId = sinon.stub().resolves({
    getId: () => 'consumer-1',
    getCapabilities: () => capabilities,
    getStatus: () => 'ACTIVE',
    isRevoked: () => false,
  });
  Object.assign(context.dataAccess, { Consumer: { findByClientIdAndImsOrgId } });
  return findByClientIdAndImsOrgId;
}

const createScrapeJob = (data) => (new ScrapeJob(
  {
    entities: {
      scrapeJob: {
        model: {
          schema: { attributes: { status: { type: 'string', get: (value) => value } } },
        },
        patch: sinon.stub().returns({ go: () => { }, set: () => { } }),
        remove: sinon.stub().returns({ go: () => { } }),
      },
    },
  },
  {
    log: console,
    getCollection: stub().returns({
      schema: ScrapeJobSchema,
      findById: stub(),
    }),
  },
  ScrapeJobSchema,
  data,
  console,
));

const createScrapeUrl = (data) => (new ScrapeUrl(
  { entities: { scrapeUrl: {} } },
  {
    log: console,
    getCollection: stub().returns({
      schema: ScrapeUrlSchema,
      findById: stub(),
    }),
  },
  ScrapeUrlSchema,
  data,
  console,
));

describe('ScrapeJobController tests', () => {
  let sandbox;
  let scrapeJobController;
  let baseContext;
  let mockSqsClient;
  let mockDataAccess;
  let scrapeJobConfiguration;
  let mockAuth;
  let mockAttributes;
  let lookupAll;

  const defaultHeaders = {
    'user-agent': 'Unit test',
    'content-type': 'application/json',
  };

  const exampleCustomHeaders = {
    Authorization: 'Bearer aXsPb3183G',
  };

  const exampleJob = {
    scrapeJobId: 'f91afda0-afc8-467e-bfa3-fdbeba3037e8',
    status: 'RUNNING',
    options: {},
    baseURL: 'https://www.example.com',
    scrapeQueueId: 'spacecat-scrape-queue-1',
    processingType: 'form',
  };

  const urls = [
    'https://www.example.com/page1',
    'https://www.example.com/page2',
    'https://www.example.com/page3',
  ];

  beforeEach(() => {
    sandbox = sinon.createSandbox();

    mockSqsClient = {
      sendMessage: sandbox.stub(),
      purgeQueue: sandbox.stub(),
      getQueueMessageCount: sandbox.stub(),
    };

    mockSqsClient.getQueueMessageCount.callsFake(async (queueUrl) => {
      if (queueUrl === 'spacecat-scrape-queue-1') {
        return Promise.resolve(2);
      }
      if (queueUrl === 'spacecat-scrape-queue-2') {
        return Promise.resolve(1);
      }
      if (queueUrl === 'spacecat-scrape-queue-3') {
        return Promise.resolve(4);
      }
      return Promise.resolve(0);
    });

    // Default caller is an operator (admin). Customer and S2S cases override it.
    mockAttributes = {
      authInfo: authInfoWith({ is_admin: true }),
    };

    // Unit runs must never resolve real names (the network guard does not cover DNS).
    lookupAll = sandbox.stub(outboundDns, 'lookupAll').resolves(PUBLIC_ANSWER);

    mockDataAccess = {
      ScrapeJob: {
        allByDateRange: sandbox.stub().resolves([]),
        allByStatus: sandbox.stub().resolves([]),
        create: (data) => createScrapeJob(data),
        findById: sandbox.stub(),
      },
      ScrapeUrl: {
        allByScrapeJobId: sandbox.stub().resolves([]),
        allRecentByUrlAndProcessingType: sandbox.stub().resolves([]),
        create: (data) => createScrapeUrl(data),
      },
    };

    mockDataAccess.ScrapeJob.findById.callsFake(async (jobId) => {
      if (jobId !== exampleJob.scrapeJobId) {
        throw new ErrorWithStatusCode('Not found', 404);
      }
      return createScrapeJob(exampleJob);
    });

    scrapeJobConfiguration = {
      queues: ['spacecat-scrape-queue-1', 'spacecat-scrape-queue-2', 'spacecat-scrape-queue-3'],
      scrapeWorkerQueue: 'https://sqs.us-east-1.amazonaws.com/1234567890/scrape-worker-queue',
      scrapeQueueUrlPrefix: 'https://sqs.us-east-1.amazonaws.com/1234567890/',
      s3Bucket: 's3-bucket',
      options: {
        enableJavascript: true,
        hideConsentBanners: false,
      },
      maxUrlsPerJob: 3,
    };

    const {
      info, debug, error, warn,
    } = console;

    // Set up the base context. log.warn is stubbed (not pass-through) so that
    // fail-closed branches can be asserted — those log lines are the SRE
    // triage signal in Coralogix; a refactor that drops them must fail tests.
    baseContext = {
      log: {
        info,
        debug,
        warn: sandbox.stub().callsFake(warn),
        error: sandbox.stub().callsFake(error),
      },
      env: {
        SCRAPE_JOB_CONFIGURATION: JSON.stringify(scrapeJobConfiguration),
      },
      sqs: mockSqsClient,
      dataAccess: mockDataAccess,
      auth: mockAuth,
      attributes: mockAttributes,
      pathInfo: {
        headers: {
          ...defaultHeaders,
        },
      },
      params: {},
      data: {
        urls,
      },
    };

    scrapeJobController = ScrapeJobController(baseContext);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('should fail for a bad SCRAPE_JOB_CONFIGURATION', () => {
    baseContext.env.SCRAPE_JOB_CONFIGURATION = 'not a JSON string';
    try {
      ScrapeJobController(baseContext);
    } catch (e) {
      expect(e.message).to.equal('Invalid scrape job configuration: Unexpected token \'o\', "not a JSON string" is not valid JSON');
    }
  });

  describe('createScrapeJob', () => {
    beforeEach(() => {
      scrapeJobController = ScrapeJobController(baseContext);
    });

    it('should fail for a non-multipart/form-data request', async () => {
      delete baseContext.data;
      const response = await scrapeJobController.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
      expect(response.headers.get('x-error')).to.equal('Error: Failed to create a new scrape job: Invalid request: missing application/json request data');
    });

    it('should respond with an error code when the data format is incorrect', async () => {
      baseContext.data.urls = 'https://example.com/must/be/an/array';
      const response = await scrapeJobController.createScrapeJob(baseContext);

      expect(response.status).to.equal(400);
      expect(response.headers.get('x-error')).to.equal('Error: Failed to create a new scrape job: Invalid request: urls must be provided as a non-empty array');
    });

    it('should respond with an error code when custom header is not an object', async () => {
      baseContext.data.customHeaders = JSON.stringify([42]);
      const response = await scrapeJobController.createScrapeJob(baseContext);

      expect(response.status).to.equal(400);
      expect(response.headers.get('x-error')).to.equal('Error: Failed to create a new scrape job: Invalid request: customHeaders must be an object');
    });

    it('should reject when invalid URLs are passed in (fail closed, before the scrape client)', async () => {
      baseContext.data.urls = ['https://example.com/page1', 'not-a-valid-url'];
      const response = await scrapeJobController.createScrapeJob(baseContext);

      expect(response.status).to.equal(400);
      expect(response.headers.get('x-error')).to.equal('Invalid request: every URL must be a public http(s) destination');
      expect(mockSqsClient.sendMessage).to.not.have.been.called;
    });

    it('should reject when an invalid options object is provided', async () => {
      baseContext.data.options = 'options object should be an object, not a string';
      const response = await scrapeJobController.createScrapeJob(baseContext);

      expect(response.status).to.equal(400);
      expect(response.headers.get('x-error')).to.equal('Error: Failed to create a new scrape job: Invalid request: options must be an object');
    });

    it('should reject when an non-object options param is provided', async () => {
      baseContext.data.urls = urls;
      baseContext.data.options = [12345, 42];
      const response = await scrapeJobController.createScrapeJob(baseContext);

      expect(response.status).to.equal(400);
      expect(response.headers.get('x-error')).to.equal('Error: Failed to create a new scrape job: Invalid request: options must be an object');
    });

    it('should fail if sqs fails to send a message', async () => {
      baseContext.sqs.sendMessage = sandbox.stub().throws(new Error('Queue error'));
      const response = await scrapeJobController.createScrapeJob(baseContext);
      expect(response.status).to.equal(500);
      expect(response.headers.get('x-error')).to.equal('Failed to create a new scrape job: Queue error');
    });

    it('should sanitize non-ASCII and control chars in x-error header', async () => {
      baseContext.sqs.sendMessage = sandbox.stub().throws(new Error('Failed: https://пример.com/page\r\nX-Injected: yes'));
      const response = await scrapeJobController.createScrapeJob(baseContext);
      expect(response.status).to.equal(500);
      const xerr = response.headers.get('x-error');
      expect(xerr).to.be.a('string');
      expect(/[^\x20-\x7E]/.test(xerr)).to.equal(false);
      expect(xerr).to.not.include('\r');
      expect(xerr).to.not.include('\n');
    });

    it('should start a new scrape job', async () => {
      baseContext.data.customHeaders = {
        ...exampleCustomHeaders,
      };
      const response = await scrapeJobController.createScrapeJob(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(202);

      // Verify how many messages were sent to SQS
      // (we only send a single message now, instead of 1 per URL)
      expect(mockSqsClient.sendMessage).to.have.been.calledOnce;
      const firstCall = mockSqsClient.sendMessage.getCall(0);
      expect(firstCall.args[1].customHeaders).to.deep.equal({ Authorization: 'Bearer aXsPb3183G' });
    });

    it('should pick another scrape queue when the first one is in use', async () => {
      baseContext.dataAccess.getScrapeJobsByStatus = sandbox.stub().resolves([
        createScrapeJob({
          ...exampleJob,
        }),
      ]);
      const response = await scrapeJobController.createScrapeJob(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(202);

      // Verify how many messages were sent to SQS
      // (we only send a single message now, instead of 1 per URL)
      expect(mockSqsClient.sendMessage).to.have.been.calledOnce;

      // Check the resulting message to the scrape-worker-queue
      const firstCall = mockSqsClient.sendMessage.getCall(0);
      expect(firstCall.args[1].batch.length).to.equal(3);
      expect(firstCall.args[0]).to.equal('https://sqs.us-east-1.amazonaws.com/1234567890/scrape-worker-queue');
    });

    it('should pick up the default options when none are provided', async () => {
      baseContext.env.SCRAPE_JOB_CONFIGURATION = JSON.stringify(scrapeJobConfiguration);
      baseContext.data.customHeaders = exampleCustomHeaders;
      const response = await scrapeJobController.createScrapeJob(baseContext);
      const scrapeJob = await response.json();

      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(202);

      expect(scrapeJob.options).to.deep.equal({
        enableJavascript: true,
        hideConsentBanners: false,
      });
    });

    it('should fail when the number of URLs exceeds the maximum allowed', async () => {
      baseContext.data.urls = [
        'https://example.com/page1',
        'https://example.com/page2',
        'https://example.com/page3',
        'https://example.com/page4',
      ];
      const response = await scrapeJobController.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
      expect(response.headers.get('x-error')).to.equal('Error: Failed to create a new scrape job: Invalid request: number of URLs provided (4) exceeds the maximum allowed (3)');
    });

    it('should fail when the number of URLs exceeds the (default) maximum allowed', async () => {
      delete scrapeJobConfiguration.maxUrlsPerJob; // Should fall back to 1
      baseContext.env.SCRAPE_JOB_CONFIGURATION = JSON.stringify(scrapeJobConfiguration);
      baseContext.data.urls = [
        'https://example.com/page1',
        'https://example.com/page2',
      ];
      scrapeJobController = ScrapeJobController(baseContext);
      const response = await scrapeJobController.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
      expect(response.headers.get('x-error')).to.equal('Error: Failed to create a new scrape job: Invalid request: number of URLs provided (2) exceeds the maximum allowed (1)');
    });

    it('should fail when URLs are empty', async () => {
      baseContext.data.urls = [];
      const response = await scrapeJobController.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
      expect(response.headers.get('x-error')).to.equal('Error: Failed to create a new scrape job: Invalid request: urls must be provided as a non-empty array');
    });

    // LLMO-8164: the destination policy applies to operators too, and rejects before
    // any job is created or queued.
    describe('destination policy (operator path)', () => {
      const expectRejectedBeforeQueueing = async (response) => {
        expect(response.status).to.equal(400);
        expect(response.headers.get('x-error')).to.equal('Invalid request: every URL must be a public http(s) destination');
        expect(mockSqsClient.sendMessage).to.not.have.been.called;
      };

      [
        'https://data-svc.internal/admin',
        'http://169.254.169.254/latest/meta-data/',
        'http://2130706433/',
        'http://localhost/',
        'https://www.example.com:8443/',
        'https://user:pass@www.example.com/',
      ].forEach((url) => {
        it(`rejects ${url} without a DNS lookup`, async () => {
          baseContext.data.urls = [url];
          const response = await scrapeJobController.createScrapeJob(baseContext);
          await expectRejectedBeforeQueueing(response);
          expect(lookupAll).to.not.have.been.called;
          expect(baseContext.log.warn).to.have.been.calledWithMatch(/Scrape destination rejected: reason=/);
        });
      });

      it('rejects a public name that resolves to a private address', async () => {
        lookupAll.resolves([{ address: '10.0.12.7', family: 4 }]);
        await expectRejectedBeforeQueueing(await scrapeJobController.createScrapeJob(baseContext));
      });

      it('rejects mixed DNS answers when any address is non-public', async () => {
        lookupAll.resolves([...PUBLIC_ANSWER, { address: 'fd00::7', family: 6 }]);
        await expectRejectedBeforeQueueing(await scrapeJobController.createScrapeJob(baseContext));
      });

      it('rejects a name that does not exist', async () => {
        lookupAll.rejects(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }));
        await expectRejectedBeforeQueueing(await scrapeJobController.createScrapeJob(baseContext));
      });

      it('returns a retryable 503 on a transient resolver failure, before queueing', async () => {
        lookupAll.rejects(Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }));
        const response = await scrapeJobController.createScrapeJob(baseContext);
        expect(response.status).to.equal(503);
        expect(response.headers.get('x-error')).to.equal('Could not resolve a scrape destination; retry later');
        expect(response.headers.get('retry-after')).to.equal('5');
        expect(mockSqsClient.sendMessage).to.not.have.been.called;
      });

      it('leaves an over-limit batch to the scrape client, without any DNS work', async () => {
        baseContext.data.urls = [1, 2, 3, 4].map((n) => `https://host${n}.example.com/`);
        const response = await scrapeJobController.createScrapeJob(baseContext);
        expect(response.status).to.equal(400);
        expect(response.headers.get('x-error')).to.include('exceeds the maximum allowed (3)');
        expect(lookupAll).to.not.have.been.called;
      });

      it('resolves each hostname once per request', async () => {
        const response = await scrapeJobController.createScrapeJob(baseContext);
        expect(response.status).to.equal(202);
        expect(lookupAll).to.have.been.calledOnceWithExactly('www.example.com');
      });
    });

    // LLMO-8475: execution secrets never leave the service in a response.
    it('omits customHeaders from the 202 body while still queueing them', async () => {
      baseContext.data.customHeaders = { ...exampleCustomHeaders };
      const response = await scrapeJobController.createScrapeJob(baseContext);
      expect(response.status).to.equal(202);
      const body = await response.json();
      expect(body).to.not.have.property('customHeaders');
      expect(JSON.stringify(body)).to.not.include('aXsPb3183G');
      expect(mockSqsClient.sendMessage.getCall(0).args[1].customHeaders)
        .to.deep.equal(exampleCustomHeaders);
    });

    it('treats an S2S consumer holding scrapeJob:write as an operator', async () => {
      const lookup = asS2SConsumer(baseContext, ['scrapeJob:write']);
      const response = await scrapeJobController.createScrapeJob(baseContext);
      expect(response.status).to.equal(202);
      expect(lookup).to.have.been.calledOnce;
    });

    // LLMO-8475: an S2S credential alone grants no scrape authority; the consumer
    // record must hold the capability.
    it('does not treat an S2S consumer without scrapeJob:write as an operator', async () => {
      asS2SConsumer(baseContext, ['site:read', 'scrapeJob:read']);
      const response = await scrapeJobController.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
      expect(lookupAll).to.not.have.been.called;
      expect(mockSqsClient.sendMessage).to.not.have.been.called;
    });

    it('400s an unbound job from a non-operator before any lookup or queueing', async () => {
      baseContext.attributes.authInfo = authInfoWith({ is_admin: false });
      baseContext.dataAccess.Site = { findById: sandbox.stub() };
      const response = await scrapeJobController.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
      expect(baseContext.dataAccess.Site.findById).to.not.have.been.called;
      expect(lookupAll).to.not.have.been.called;
      expect(mockSqsClient.sendMessage).to.not.have.been.called;
    });

    it('400s a non-operator request without a JSON body', async () => {
      baseContext.attributes.authInfo = authInfoWith({ is_admin: false });
      delete baseContext.data;
      const response = await scrapeJobController.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
      expect(mockSqsClient.sendMessage).to.not.have.been.called;
    });
  });

  describe('getScrapeJobUrlResults', () => {
    it('should respond with an expected progress response', async () => {
      baseContext.dataAccess.getScrapeJobUrlResults = sandbox.stub().resolves([
        createScrapeJob({
          ...exampleJob,
        }),
      ]);

      // only need to provide enough scrape url data to satisfy the scrape-supervisor, no need
      // for all the other properties of a ImportUrl object.
      baseContext.dataAccess.ScrapeUrl.allByScrapeJobId = sandbox.stub().resolves([
        {
          getStatus: () => ScrapeJob.ScrapeUrlStatus.COMPLETE,
          getPath: () => 'path/to/result1',
          getUrl: () => 'https://example.com/page1',
          getReason: () => null,
        },
        {
          getStatus: () => ScrapeJob.ScrapeUrlStatus.COMPLETE,
          getPath: () => 'path/to/result2',
          getUrl: () => 'https://example.com/page2',
          getReason: () => null,
        },
        {
          getStatus: () => ScrapeJob.ScrapeUrlStatus.RUNNING,
          getPath: () => 'path/to/result3',
          getUrl: () => 'https://example.com/page3',
          getReason: () => null,
        },
        {
          getStatus: () => ScrapeJob.ScrapeUrlStatus.PENDING,
          getPath: () => 'path/to/result5',
          getUrl: () => 'https://example.com/page5',
          getReason: () => null,
        },
        {
          getStatus: () => ScrapeJob.ScrapeUrlStatus.REDIRECT,
          getPath: () => 'path/to/result6',
          getUrl: () => 'https://example.com/page6',
          getReason: () => null,
        },
        {
          getStatus: () => ScrapeJob.ScrapeUrlStatus.FAILED,
          getPath: () => 'path/to/result7',
          getUrl: () => 'https://example.com/page7',
          getReason: () => 'An error occurred',
        },
      ]);

      baseContext.params.jobId = exampleJob.scrapeJobId;
      scrapeJobController = ScrapeJobController(baseContext);
      const response = await scrapeJobController.getScrapeJobUrlResults(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(200);
      const results = await response.json();
      expect(results).to.deep.equal({
        jobId: exampleJob.scrapeJobId,
        results: [
          {
            url: 'https://example.com/page1',
            status: 'COMPLETE',
            reason: null,
            path: 'path/to/result1',
          },
          {
            url: 'https://example.com/page2',
            status: 'COMPLETE',
            reason: null,
            path: 'path/to/result2',
          },
          {
            url: 'https://example.com/page3',
            status: 'RUNNING',
            reason: null,
            path: 'path/to/result3',
          },
          {
            url: 'https://example.com/page5',
            status: 'PENDING',
            reason: null,
            path: 'path/to/result5',
          },
          {
            url: 'https://example.com/page6',
            status: 'REDIRECT',
            reason: null,
            path: 'path/to/result6',
          },
          {
            url: 'https://example.com/page7',
            status: 'FAILED',
            reason: 'An error occurred',
            path: 'path/to/result7',
          },
        ],
      });
    });

    it('should respond a job not found for non existent jobs', async () => {
      baseContext.dataAccess.getScrapeJobByID = sandbox.stub().resolves(null);
      baseContext.params.jobId = '3ec88567-c9f8-4fb1-8361-b53985a2898b'; // non existent job

      scrapeJobController = ScrapeJobController(baseContext);
      const response = await scrapeJobController.getScrapeJobUrlResults(baseContext);
      expect(response.status).to.equal(404);
    });

    it('should return default values when no scrape urls are available', async () => {
      baseContext.dataAccess.getScrapeJobProgress = sandbox.stub().resolves([
        createScrapeJob({ ...exampleJob }),
      ]);

      baseContext.params.jobId = exampleJob.scrapeJobId;
      scrapeJobController = ScrapeJobController(baseContext);

      const response = await scrapeJobController.getScrapeJobUrlResults(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(200);

      expect(await response.json()).to.deep.equal({
        jobId: exampleJob.scrapeJobId,
        results: [],
      });
    });

    it('should handle errors while trying to fetch scrape job url results gracefully', async () => {
      baseContext.dataAccess.ScrapeUrl.allByScrapeJobId = sandbox.stub().rejects(new Error('Failed to fetch scrape job url results'));
      baseContext.params.jobId = exampleJob.scrapeJobId;
      const response = await scrapeJobController.getScrapeJobUrlResults(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(500);
      expect(response.headers.get('x-error')).to.equal('Failed to fetch the scrape job result: Failed to fetch scrape job url results');
    });
  });

  describe('getScrapeJobStatus', () => {
    it('should fail when jobId is not provided', async () => {
      const response = await scrapeJobController.getScrapeJobStatus(baseContext);

      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(400);
      expect(response.headers.get('x-error')).to.equal('Error: Job ID is required');
    });

    it('should return 404 when the jobID cannot be found', async () => {
      baseContext.params.jobId = '3ec88567-c9f8-4fb1-8361-b53985a2898b'; // non existent job
      const response = await scrapeJobController.getScrapeJobStatus(baseContext);

      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(404);
      expect(response.headers.get('x-error')).to.equal('Error: Failed to fetch scrape job status for jobId: 3ec88567-c9f8-4fb1-8361-b53985a2898b, message: Not found');
    });

    it('should return job details for a valid jobId', async () => {
      baseContext.params.jobId = exampleJob.scrapeJobId;
      const response = await scrapeJobController.getScrapeJobStatus(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(200);
      const jobStatus = await response.json();
      expect(jobStatus.id).to.equal('f91afda0-afc8-467e-bfa3-fdbeba3037e8');
      expect(jobStatus.baseURL).to.equal('https://www.example.com');
      expect(jobStatus.status).to.equal('RUNNING');
      expect(jobStatus.options).to.deep.equal({});
    });

    it('should handle errors while trying to fetch scrape job status gracefully', async () => {
      baseContext.dataAccess.ScrapeJob.findById = sandbox.stub().rejects(new Error('Failed to fetch scrape job status'));
      baseContext.params.jobId = exampleJob.scrapeJobId;
      const response = await scrapeJobController.getScrapeJobStatus(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(500);
      expect(response.headers.get('x-error')).to.equal('Failed to fetch scrape job status for jobId: f91afda0-afc8-467e-bfa3-fdbeba3037e8, message: Failed to fetch scrape job status');
    });
  });

  describe('getScrapeJobsByDateRange', () => {
    it('should throw an error when startDate is not present', async () => {
      baseContext.params.endDate = '2024-05-29T14:26:00.000Z';
      const response = await scrapeJobController.getScrapeJobsByDateRange(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(400);
      expect(response.headers.get('x-error')).to.equal('Error: Invalid request: startDate and endDate must be in ISO 8601 format');
    });

    it('should throw an error when endDate is not present', async () => {
      baseContext.params.startDate = '2024-05-29T14:26:00.000Z';
      const response = await scrapeJobController.getScrapeJobsByDateRange(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(400);
      expect(response.headers.get('x-error')).to.equal('Error: Invalid request: startDate and endDate must be in ISO 8601 format');
    });

    it('should return an array of scrape jobs', async () => {
      const job = createScrapeJob(exampleJob);
      baseContext.dataAccess.ScrapeJob.allByDateRange = sandbox.stub().resolves([job]);
      baseContext.params.startDate = '2022-10-05T14:48:00.000Z';
      baseContext.params.endDate = '2022-10-07T14:48:00.000Z';

      const response = await scrapeJobController.getScrapeJobsByDateRange(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(200);
      const responseResult = await response.json();
      expect(responseResult[0].baseURL).to.equal('https://www.example.com');
    });

    it('should handle errors while trying to fetch scrape jobs by date range gracefully', async () => {
      baseContext.dataAccess.ScrapeJob.allByDateRange = sandbox.stub().rejects(new Error('Failed to fetch scrape jobs by date range'));
      baseContext.params.startDate = '2022-10-05T14:48:00.000Z';
      baseContext.params.endDate = '2022-10-07T14:48:00.000Z';

      const response = await scrapeJobController.getScrapeJobsByDateRange(baseContext);
      expect(response).to.be.instanceOf(Response);
      expect(response.status).to.equal(500);
      expect(response.headers.get('x-error')).to.equal('Failed to fetch scrape jobs between startDate: 2022-10-05T14:48:00.000Z and endDate: 2022-10-07T14:48:00.000Z, Failed to fetch scrape jobs by date range');
    });
  });

  describe('ScrapeJobSupervisor', () => {
    it('should fail to validate the required services, if one is missing', async () => {
      const context = {
        ...baseContext,
        dataAccess: undefined,
      };
      expect(() => ScrapeJobController(context)).to.throw('Invalid services: dataAccess is required');
    });
  });

  describe('getScrapeJobsByBaseURL', () => {
    it('should return an array of scrape jobs', async () => {
      const job = createScrapeJob(exampleJob);
      baseContext.dataAccess.ScrapeJob.allByBaseURL = sandbox.stub().resolves([job]);
      baseContext.params.baseURL = 'aHR0cHM6Ly93d3cuZXhhbXBsZS5jb20=';

      const response = await scrapeJobController.getScrapeJobsByBaseURL(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(200);
      const responseResult = await response.json();
      expect(responseResult[0].baseURL).to.equal('https://www.example.com');
    });

    it('should return an array of scrape jobs for baseUrl and processingType', async () => {
      const job = createScrapeJob(exampleJob);
      baseContext.dataAccess.ScrapeJob.allByBaseURLAndProcessingType = sandbox
        .stub()
        .resolves([job]);
      baseContext.params.baseURL = 'aHR0cHM6Ly93d3cuZXhhbXBsZS5jb20=';
      baseContext.params.processingType = 'form';

      const response = await scrapeJobController.getScrapeJobsByBaseURL(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(200);
      const responseResult = await response.json();
      expect(responseResult[0].baseURL).to.equal('https://www.example.com');
    });

    it('should return an empty array if no jobs are found for this baseUrl', async () => {
      baseContext.dataAccess.ScrapeJob.allByBaseURL = sandbox.stub().resolves([]);
      baseContext.params.baseURL = 'aHR0cHM6Ly93d3cuZXhhbXBsZS5jb20=';

      const response = await scrapeJobController.getScrapeJobsByBaseURL(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(200);
      const responseResult = await response.json();
      expect(responseResult).to.deep.equal([]);
    });

    it('should handle errors while trying to fetch scrape jobs by baseURL gracefully', async () => {
      baseContext.dataAccess.ScrapeJob.allByBaseURL = sandbox.stub().rejects(new Error('Failed to fetch scrape jobs by baseURL'));
      baseContext.params.baseURL = 'aHR0cHM6Ly93d3cuZXhhbXBsZS5jb20=';

      const response = await scrapeJobController.getScrapeJobsByBaseURL(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(500);
      expect(response.headers.get('x-error')).to.equal('Failed to fetch scrape jobs by baseURL: https://www.example.com, Failed to fetch scrape jobs by baseURL');
    });

    it('should handle invalid baseURL gracefully', async () => {
      baseContext.params.baseURL = 'invalid-baseURL';
      const response = await scrapeJobController.getScrapeJobsByBaseURL(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(400);
      expect(response.headers.get('x-error')).to.equal('Invalid request: baseURL must be a valid URL');
    });

    it('should handle errors when no baseUrl is provided', async () => {
      baseContext.params.baseURL = '';
      const response = await scrapeJobController.getScrapeJobsByBaseURL(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(400);
      expect(response.headers.get('x-error')).to.equal('Base URL required');
    });
  });

  describe('getScrapeUrlByProcessingType', () => {
    const encodedUrl = Buffer.from('https://www.example.com/page1').toString('base64');
    const oldestSupportedAge = Math.floor(
      (Date.now() - Date.parse('0001-01-01T00:00:00.000Z')) / 3600000,
    );

    beforeEach(() => {
      scrapeJobController = ScrapeJobController(baseContext);
    });

    [
      { maxAge: undefined, expected: 168, processingType: 'form' },
      { maxAge: '672', expected: 672, processingType: 'form' },
      { maxAge: 672, expected: 672, processingType: '' },
      { maxAge: oldestSupportedAge, expected: oldestSupportedAge, processingType: 'form' },
    ].forEach(({ maxAge, expected, processingType }) => {
      it(`uses ${expected} hours when maxAge is ${maxAge} and type is ${processingType}`, async () => {
        baseContext.params.url = encodedUrl;
        baseContext.params.processingType = processingType;
        baseContext.data = maxAge === undefined ? {} : { maxAge };

        const response = await scrapeJobController.getScrapeUrlByProcessingType(baseContext);

        expect(response.status).to.equal(200);
        expect(mockDataAccess.ScrapeUrl.allRecentByUrlAndProcessingType)
          .to.have.been.calledOnceWithExactly(
            'https://www.example.com/page1',
            processingType || 'default',
            expected,
          );
      });
    });

    ['', ' ', 'invalid', '1.5', '12hours', '0x10', 'Infinity', '-1', '0',
      null, true, ['672'], {}, { toString: null, valueOf: null },
      oldestSupportedAge + 1, '18000000', '9007199254740993',
      Number.MAX_SAFE_INTEGER].forEach((maxAge) => {
      it(`rejects invalid maxAge ${JSON.stringify(maxAge)} before querying`, async () => {
        baseContext.params.url = encodedUrl;
        baseContext.data = { maxAge };

        const response = await scrapeJobController.getScrapeUrlByProcessingType(baseContext);

        expect(response.status).to.equal(400);
        expect(response.headers.get('x-error'))
          .to.equal('maxAge must be a positive integer number of hours');
        expect(mockDataAccess.ScrapeUrl.allRecentByUrlAndProcessingType).not.to.have.been.called;
      });
    });

    it('should return 400 when URL is not provided', async () => {
      baseContext.params.url = '';
      baseContext.params.processingType = 'form';

      const response = await scrapeJobController.getScrapeUrlByProcessingType(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(400);
      expect(response.headers.get('x-error')).to.equal('A valid URL is required');
    });

    it('should return 400 when decoded URL is not a valid URL', async () => {
      baseContext.params.url = Buffer.from('not-a-url').toString('base64');
      baseContext.params.processingType = 'form';

      const response = await scrapeJobController.getScrapeUrlByProcessingType(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(400);
      expect(response.headers.get('x-error')).to.equal('Invalid request: url must be a valid URL');
    });

    it('should return 400 when decoded URL contains multi-line content', async () => {
      const multiLine = 'httpsvw-karrier.de-section\nsecond line\nthird line';
      baseContext.params.url = Buffer.from(multiLine).toString('base64');
      baseContext.params.processingType = 'form';

      const response = await scrapeJobController.getScrapeUrlByProcessingType(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(400);
      expect(response.headers.get('x-error')).to.equal('Invalid request: url must be a valid URL');
    });

    it('should return empty array when no scrape URLs are found', async () => {
      // eslint-disable-next-line max-len
      baseContext.dataAccess.ScrapeUrl.allRecentByUrlAndProcessingType = sandbox.stub().resolves([]);
      baseContext.params.url = encodedUrl;
      baseContext.params.processingType = '';

      const response = await scrapeJobController.getScrapeUrlByProcessingType(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(200);
      const result = await response.json();
      expect(result).to.deep.equal([]);
    });

    it('should return sorted scrape URLs when results are found', async () => {
      const mockScrapeUrls = [
        createScrapeUrl({
          url: 'https://www.example.com/page1',
          processingType: 'form',
          status: 'COMPLETE',
          createdAt: '2024-01-01T10:00:00.000Z',
          path: 'path/to/result1',
        }),
        createScrapeUrl({
          url: 'https://www.example.com/page2',
          processingType: 'form',
          status: 'COMPLETE',
          createdAt: '2024-01-02T10:00:00.000Z',
          path: 'path/to/result2',
        }),
        createScrapeUrl({
          url: 'https://www.example.com/page3',
          processingType: 'form',
          status: 'COMPLETE',
          createdAt: '2024-01-01T15:00:00.000Z',
          path: 'path/to/result3',
        }),
      ];

      // eslint-disable-next-line max-len
      baseContext.dataAccess.ScrapeUrl.allRecentByUrlAndProcessingType = sandbox.stub().resolves(mockScrapeUrls);
      baseContext.params.url = encodedUrl;
      baseContext.params.processingType = 'form';

      const response = await scrapeJobController.getScrapeUrlByProcessingType(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(200);
      const result = await response.json();

      // Results should be sorted by createdAt in descending order (newest first)
      expect(result).to.have.lengthOf(3);
      expect(result[0].createdAt).to.equal('2024-01-02T10:00:00.000Z');
      expect(result[1].createdAt).to.equal('2024-01-01T15:00:00.000Z');
      expect(result[2].createdAt).to.equal('2024-01-01T10:00:00.000Z');
    });

    it('should handle errors gracefully', async () => {
      baseContext.dataAccess.ScrapeUrl.allRecentByUrlAndProcessingType = sandbox.stub().rejects(new Error('Database connection failed'));
      baseContext.params.url = encodedUrl;
      baseContext.params.processingType = 'form';

      const response = await scrapeJobController.getScrapeUrlByProcessingType(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(500);
      expect(response.headers.get('x-error')).to.equal('Failed to fetch scrape URL by URL: https://www.example.com/page1 and processing type: form, Database connection failed');
    });

    it('should strip CR/LF from x-error header so multi-line errors do not crash the Lambda', async () => {
      const multiLineErrorMessage = 'Boom\nstack trace line 1\r\nstack trace line 2';
      baseContext.dataAccess.ScrapeUrl.allRecentByUrlAndProcessingType = sandbox
        .stub()
        .rejects(new Error(multiLineErrorMessage));
      baseContext.params.url = encodedUrl;
      baseContext.params.processingType = 'form';

      const response = await scrapeJobController.getScrapeUrlByProcessingType(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(500);
      const errorHeader = response.headers.get('x-error');
      expect(errorHeader).to.be.a('string');
      expect(errorHeader).to.not.match(/[\r\n]/);
      expect(errorHeader).to.include('Boom');
      expect(errorHeader).to.include('stack trace line 1');
      expect(errorHeader).to.include('stack trace line 2');
    });

    it('should truncate very long error messages in x-error header to 500 chars', async () => {
      const longTail = 'x'.repeat(2000);
      baseContext.dataAccess.ScrapeUrl.allRecentByUrlAndProcessingType = sandbox
        .stub()
        .rejects(new Error(longTail));
      baseContext.params.url = encodedUrl;
      baseContext.params.processingType = 'form';

      const response = await scrapeJobController.getScrapeUrlByProcessingType(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(500);
      expect(response.headers.get('x-error').length).to.be.at.most(500);
    });

    it('should fall back to default x-error message when error has empty message', async () => {
      // Force the decode step to throw an empty-message Error so it reaches
      // createErrorResponse before any caller (e.g. scrape-client) can wrap it
      // with a non-empty prefix.
      const originalBufferFrom = Buffer.from;
      sandbox.stub(Buffer, 'from').callsFake((...args) => {
        if (args[1] === 'base64') {
          throw new Error('');
        }
        return originalBufferFrom(...args);
      });

      baseContext.params.url = encodedUrl;
      baseContext.params.processingType = 'form';

      const response = await scrapeJobController.getScrapeUrlByProcessingType(baseContext);
      expect(response).to.be.an.instanceOf(Response);
      expect(response.status).to.equal(500);
      expect(response.headers.get('x-error')).to.equal('Internal server error');
    });

    it('should decode base64 URL correctly', async () => {
      const allRecentByUrlAndProcessingTypeStub = sandbox.stub().resolves([]);
      // eslint-disable-next-line max-len
      baseContext.dataAccess.ScrapeUrl.allRecentByUrlAndProcessingType = allRecentByUrlAndProcessingTypeStub;
      baseContext.params.url = encodedUrl;
      baseContext.params.processingType = 'form';

      await scrapeJobController.getScrapeUrlByProcessingType(baseContext);

      // Verify the decoded URL was passed to the data access layer
      expect(allRecentByUrlAndProcessingTypeStub).to.have.been.calledOnce;
      const callArgs = allRecentByUrlAndProcessingTypeStub.getCall(0).args;
      expect(callArgs[0]).to.equal('https://www.example.com/page1');
      expect(callArgs[1]).to.equal('form');
    });
  });

  // LLMO-8475: scrape jobs have no trusted owner, so their records are operator-only,
  // and the gate runs before any lookup.
  describe('scrape job reads are operator-only', () => {
    const SECRET = 'token SENTINEL-scrape-secret';
    const jobWithSecret = () => createScrapeJob({
      ...exampleJob,
      customHeaders: { Authorization: SECRET, Cookie: 'session=SENTINEL' },
    });

    const readers = [
      ['getScrapeJobsByDateRange', () => {
        baseContext.params.startDate = '2022-10-05T14:48:00.000Z';
        baseContext.params.endDate = '2022-10-07T14:48:00.000Z';
      }, () => mockDataAccess.ScrapeJob.allByDateRange],
      ['getScrapeJobStatus', () => {
        baseContext.params.jobId = exampleJob.scrapeJobId;
      }, () => mockDataAccess.ScrapeJob.findById],
      ['getScrapeJobUrlResults', () => {
        baseContext.params.jobId = exampleJob.scrapeJobId;
      }, () => mockDataAccess.ScrapeJob.findById],
      ['getScrapeJobsByBaseURL', () => {
        baseContext.params.baseURL = Buffer.from('https://www.example.com').toString('base64');
        mockDataAccess.ScrapeJob.allByBaseURL = sandbox.stub().resolves([]);
      }, () => mockDataAccess.ScrapeJob.allByBaseURL],
      ['getScrapeUrlByProcessingType', () => {
        baseContext.params.url = Buffer.from('https://www.example.com/page1').toString('base64');
        baseContext.params.processingType = 'form';
      }, () => mockDataAccess.ScrapeUrl.allRecentByUrlAndProcessingType],
    ];

    readers.forEach(([handler, setUp, lookup]) => {
      it(`${handler}: 403s a non-operator before any lookup`, async () => {
        setUp();
        // An LLMO administrator of their own org is still not a scrape operator.
        baseContext.attributes.authInfo = authInfoWith({
          is_admin: false, is_llmo_administrator: true,
        });
        const response = await ScrapeJobController(baseContext)[handler](baseContext);
        expect(response.status).to.equal(403);
        expect(lookup()).to.not.have.been.called;
        expect(mockDataAccess.ScrapeUrl.allByScrapeJobId).to.not.have.been.called;
        expect(baseContext.log.warn).to.have.been.calledWithMatch(/\[acl\] Denied GET \/tools\/scrape\/jobs/);
      });
    });

    it('allows a read-only admin', async () => {
      baseContext.attributes.authInfo = authInfoWith({ is_read_only_admin: true });
      baseContext.params.jobId = exampleJob.scrapeJobId;
      const response = await ScrapeJobController(baseContext).getScrapeJobStatus(baseContext);
      expect(response.status).to.equal(200);
    });

    it('allows an S2S consumer holding scrapeJob:read', async () => {
      asS2SConsumer(baseContext, ['scrapeJob:read']);
      baseContext.params.jobId = exampleJob.scrapeJobId;
      const response = await ScrapeJobController(baseContext).getScrapeJobStatus(baseContext);
      expect(response.status).to.equal(200);
    });

    it('denies an S2S consumer without scrapeJob:read before any lookup', async () => {
      const lookup = asS2SConsumer(baseContext, ['site:read', 'scrapeJob:write']);
      baseContext.params.jobId = exampleJob.scrapeJobId;
      const response = await ScrapeJobController(baseContext).getScrapeJobStatus(baseContext);
      expect(response.status).to.equal(403);
      expect((await response.json()).message).to.equal('Only scrape operators can read scrape jobs');
      expect(lookup).to.have.been.calledOnce;
      expect(mockDataAccess.ScrapeJob.findById).to.not.have.been.called;
      // The denial log names the consumer, so an S2S 403 can be traced.
      expect(baseContext.log.warn).to.have.been.calledWithMatch(
        /\[acl\] Denied GET \/tools\/scrape\/jobs\/:jobId - reason=missing-capability clientId=client-1 consumerId=consumer-1/,
      );
    });

    it('passes through an empty job lookup unchanged', async () => {
      mockDataAccess.ScrapeJob.findById = sandbox.stub().resolves(null);
      baseContext.params.jobId = exampleJob.scrapeJobId;
      const response = await ScrapeJobController(baseContext).getScrapeJobStatus(baseContext);
      expect(response.status).to.equal(200);
    });

    it('getScrapeJobStatus omits customHeaders', async () => {
      mockDataAccess.ScrapeJob.findById = sandbox.stub().resolves(jobWithSecret());
      baseContext.params.jobId = exampleJob.scrapeJobId;
      const response = await ScrapeJobController(baseContext).getScrapeJobStatus(baseContext);
      const body = await response.json();
      expect(body).to.not.have.property('customHeaders');
      expect(JSON.stringify(body)).to.not.include('SENTINEL');
    });

    it('getScrapeJobsByDateRange omits customHeaders', async () => {
      mockDataAccess.ScrapeJob.allByDateRange = sandbox.stub().resolves([jobWithSecret()]);
      baseContext.params.startDate = '2022-10-05T14:48:00.000Z';
      baseContext.params.endDate = '2022-10-07T14:48:00.000Z';
      const response = await ScrapeJobController(baseContext).getScrapeJobsByDateRange(baseContext);
      const body = await response.json();
      expect(body).to.have.lengthOf(1);
      expect(body[0]).to.not.have.property('customHeaders');
      expect(JSON.stringify(body)).to.not.include('SENTINEL');
    });

    it('getScrapeJobsByBaseURL omits customHeaders', async () => {
      mockDataAccess.ScrapeJob.allByBaseURL = sandbox.stub().resolves([jobWithSecret()]);
      baseContext.params.baseURL = Buffer.from('https://www.example.com').toString('base64');
      const response = await ScrapeJobController(baseContext).getScrapeJobsByBaseURL(baseContext);
      const body = await response.json();
      expect(body).to.have.lengthOf(1);
      expect(body[0]).to.not.have.property('customHeaders');
      expect(JSON.stringify(body)).to.not.include('SENTINEL');
    });
  });

  describe('createScrapeJob — auth resolution branch (enableAuthentication=true)', () => {
    const validSiteId = 'b520b4cf-dc73-49de-8573-0eb44b123e0d';
    const previewBaseURL = 'https://www.okta.com';
    let probeStub;
    let mockSite;
    let mockAccessControl;

    beforeEach(() => {
      mockSite = {
        getId: () => validSiteId,
        getBaseURL: () => `${previewBaseURL}/`,
        getAuthoringType: () => SiteModel.AUTHORING_TYPES.SO,
        getDeliveryType: () => SiteModel.DELIVERY_TYPES.OTHER,
      };

      baseContext.dataAccess.Site = {
        findById: sandbox.stub().resolves(mockSite),
      };

      // A site member (not an operator) by default: the site-bound path.
      mockAccessControl = {
        hasAccess: sandbox.stub().resolves(true),
        scrapeOperatorAccess: sandbox.stub().resolves({ allowed: false, reason: 'not-operator' }),
      };

      probeStub = sandbox.stub(pinnedHttp, 'head').resolves({ status: 401 });

      baseContext.data = {
        urls: ['https://www.okta.com/login'],
        metaData: { siteId: validSiteId },
        options: { enableAuthentication: true },
      };
    });

    async function buildController(overrides = {}) {
      const ControllerWithMocks = await esmock('../../src/controllers/scrapeJob.js', {
        '../../src/support/utils.js': {
          ...utils,
          getIMSPromiseToken: overrides.getIMSPromiseToken || (async () => null),
          ErrorWithStatusCode: utils.ErrorWithStatusCode,
        },
        '../../src/support/access-control-util.js': {
          default: { fromContext: () => mockAccessControl },
        },
        '@adobe-aem-sites/spacecat-shared-ims-client': {
          retrievePageAuthentication: overrides.retrievePageAuthentication
            || (async () => 'static-page-auth-token'),
        },
      });
      return ControllerWithMocks(baseContext);
    }

    it('400s when metaData.siteId is missing', async () => {
      baseContext.data = {
        urls: ['https://www.okta.com/login'],
        options: { enableAuthentication: true },
      };
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
    });

    it('400s when metaData.siteId is not a valid UUID', async () => {
      baseContext.data.metaData.siteId = 'not-a-uuid';
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
    });

    it('404s when site is not found', async () => {
      baseContext.dataAccess.Site.findById.resolves(null);
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(404);
    });

    it('500s when Site.findById throws', async () => {
      baseContext.dataAccess.Site.findById.rejects(new Error('db down'));
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(500);
    });

    it('403s when caller has no access to site', async () => {
      mockAccessControl.hasAccess.resolves(false);
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(403);
    });

    it('500s when site has invalid baseURL', async () => {
      mockSite.getBaseURL = () => 'not a url';
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(500);
    });

    it('injects token Authorization header for non-promise site (HEAD 401)', async () => {
      const ctrl = await buildController({
        retrievePageAuthentication: async () => 'okta-page-auth-token',
      });
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(202);
      expect(mockSqsClient.sendMessage).to.have.been.calledOnce;
      const sentBody = mockSqsClient.sendMessage.getCall(0).args[1];
      expect(sentBody.customHeaders).to.deep.equal({
        Authorization: 'token okta-page-auth-token',
      });
    });

    it('injects Bearer Authorization header for AEM_CS site with promise token cookie', async () => {
      mockSite.getAuthoringType = () => SiteModel.AUTHORING_TYPES.CS;
      mockSite.getDeliveryType = () => SiteModel.DELIVERY_TYPES.AEM_CS;
      baseContext.pathInfo = { headers: { cookie: 'promiseToken=cookie-token-abc' } };

      const ctrl = await buildController({
        retrievePageAuthentication: async () => 'cs-access-token',
      });
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(202);
      const sentBody = mockSqsClient.sendMessage.getCall(0).args[1];
      expect(sentBody.customHeaders.Authorization).to.equal('Bearer cs-access-token');
    });

    it('falls back to IMS when promiseToken cookie missing for CS_CW site', async () => {
      mockSite.getAuthoringType = () => SiteModel.AUTHORING_TYPES.CS_CW;
      mockSite.getDeliveryType = () => SiteModel.DELIVERY_TYPES.AEM_CS;

      const ctrl = await buildController({
        getIMSPromiseToken: async () => ({ promise_token: 'ims-token' }),
        retrievePageAuthentication: async () => 'cw-access-token',
      });
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(202);
      const sentBody = mockSqsClient.sendMessage.getCall(0).args[1];
      expect(sentBody.customHeaders.Authorization).to.equal('Bearer cw-access-token');
    });

    it('returns 400 when IMS promise token resolution throws ErrorWithStatusCode', async () => {
      mockSite.getAuthoringType = () => SiteModel.AUTHORING_TYPES.AMS;
      mockSite.getDeliveryType = () => SiteModel.DELIVERY_TYPES.AEM_CS;
      const ctrl = await buildController({
        getIMSPromiseToken: async () => {
          throw new ErrorWithStatusCode('Missing Authorization header', 400);
        },
      });
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
    });

    it('returns 500 when IMS promise token resolution throws generic error', async () => {
      mockSite.getAuthoringType = () => SiteModel.AUTHORING_TYPES.AMS;
      mockSite.getDeliveryType = () => SiteModel.DELIVERY_TYPES.AEM_CS;
      const ctrl = await buildController({
        getIMSPromiseToken: async () => {
          throw new Error('IMS down');
        },
      });
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(500);
    });

    it('returns 500 when retrievePageAuthentication throws', async () => {
      const ctrl = await buildController({
        retrievePageAuthentication: async () => {
          throw new Error('secret missing');
        },
      });
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(500);
    });

    it('delegates transparently with no header injection when HEAD returns 2xx', async () => {
      probeStub.resolves({ status: 200 });
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(202);
      const sentBody = mockSqsClient.sendMessage.getCall(0).args[1];
      expect(sentBody.customHeaders).to.be.undefined;
    });

    it('fails closed (502) when HEAD probe throws — auth was explicitly requested', async () => {
      probeStub.rejects(new Error('network'));
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(502);
      expect(mockSqsClient.sendMessage).to.not.have.been.called;
      expect(baseContext.log.warn).to.have.been.calledWithMatch(
        sinon.match(/HEAD probe failed for https:\/\/www\.okta\.com/),
      );
    });

    it('fails closed (502) when HEAD returns a 3xx (redirects are never followed)', async () => {
      probeStub.resolves({ status: 302 });
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(502);
      expect(mockSqsClient.sendMessage).to.not.have.been.called;
      expect(baseContext.log.warn).to.have.been.calledWithMatch(
        sinon.match(/ambiguous status 302/),
      );
    });

    it('fails closed (502) when HEAD returns 5xx', async () => {
      probeStub.resolves({ status: 503 });
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(502);
      expect(baseContext.log.warn).to.have.been.calledWithMatch(
        sinon.match(/ambiguous status 503/),
      );
    });

    it('fails closed (502) when HEAD probe aborts on timeout', async () => {
      const abortErr = new Error('The operation was aborted');
      abortErr.name = 'TimeoutError';
      probeStub.rejects(abortErr);
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(502);
      expect(baseContext.log.warn).to.have.been.calledWithMatch(
        sinon.match(/TimeoutError/),
      );
    });

    it('probes the site origin at the address the destination policy checked', async () => {
      lookupAll.resolves([{ address: '104.18.0.9', family: 4 }]);
      const ctrl = await buildController();
      await ctrl.createScrapeJob(baseContext);
      expect(probeStub).to.have.been.calledOnce;
      const [destination, timeoutMs] = probeStub.getCall(0).args;
      expect(destination.url.origin).to.equal(previewBaseURL);
      expect(destination).to.include({ address: '104.18.0.9', family: 4 });
      expect(timeoutMs).to.equal(3000);
    });

    it('400s before probing when the site origin resolves to a private address', async () => {
      lookupAll.resolves([{ address: '10.0.0.8', family: 4 }]);
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
      expect(probeStub).to.not.have.been.called;
      expect(mockSqsClient.sendMessage).to.not.have.been.called;
    });

    it('probes with the same DNS answer that approved the URLs (one lookup)', async () => {
      lookupAll.resolves([{ address: '104.18.0.9', family: 4 }]);
      const ctrl = await buildController();
      await ctrl.createScrapeJob(baseContext);
      expect(lookupAll).to.have.been.calledOnceWithExactly('www.okta.com');
      expect(probeStub.getCall(0).args[0]).to.include({ address: '104.18.0.9' });
    });

    it('returns a retryable 503 when the site origin cannot be resolved for now', async () => {
      lookupAll.rejects(Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }));
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(503);
      expect(probeStub).to.not.have.been.called;
      expect(mockSqsClient.sendMessage).to.not.have.been.called;
    });

    it('checks the site origin before probing even when the URL check was skipped', async () => {
      // An over-limit batch skips the URL check (the scrape client rejects it later),
      // so the probe target is resolved on its own and must still be public.
      baseContext.data.urls = [1, 2, 3, 4].map((n) => `https://www.okta.com/page${n}`);
      lookupAll.resolves([{ address: '127.0.0.1', family: 4 }]);
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
      expect(probeStub).to.not.have.been.called;
      expect(mockSqsClient.sendMessage).to.not.have.been.called;
    });

    it('runs a site-bound job for a site member without probing or minting', async () => {
      baseContext.data.options = {};
      const retrieveStub = sinon.stub().resolves('should-not-be-called');
      const ctrl = await buildController({ retrievePageAuthentication: retrieveStub });
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(202);
      expect(probeStub).to.not.have.been.called;
      expect(retrieveStub).to.not.have.been.called;
      expect(mockAccessControl.hasAccess).to.have.been.calledOnceWith(mockSite);
    });

    it('403s a site-bound job for a site the caller cannot access, before any lookup', async () => {
      baseContext.data.options = {};
      mockAccessControl.hasAccess.resolves(false);
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(403);
      expect(lookupAll).to.not.have.been.called;
      expect(mockSqsClient.sendMessage).to.not.have.been.called;
    });

    it('400s customHeaders from a non-operator', async () => {
      baseContext.data.customHeaders = { Host: 'data-svc.internal' };
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
      expect((await response.json()).message).to.equal(
        'Invalid request: customHeaders are restricted to scrape operators',
      );
      expect(baseContext.dataAccess.Site.findById).to.not.have.been.called;
      expect(mockSqsClient.sendMessage).to.not.have.been.called;
    });

    it('accepts empty customHeaders from a non-operator, and forwards none', async () => {
      baseContext.data.customHeaders = {};
      baseContext.data.options = {};
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(202);
      expect(mockSqsClient.sendMessage.getCall(0).args[1].customHeaders).to.equal(undefined);
    });

    // Review finding (round 4): content-scraper builds output keys from worker
    // options (`storagePrefix` joined into `scrapes/{jobId}/...`), so a site member
    // must not reach them: a traversal would write under another site's prefix.
    [
      ['a worker-only option', { options: { storagePrefix: '../../../../scrapes/victim/x' } }],
      ['rejectRedirects', { options: { rejectRedirects: false } }],
      ['a non-object options', { options: 'storagePrefix' }],
      ['an inherited option key', { options: JSON.parse('{"__proto__": {"x": 1}}') }],
      ['a path in screenshotTypes', { options: { screenshotTypes: ['../../x'] } }],
      ['too many screenshotTypes', { options: { screenshotTypes: Array(6).fill('fullPage') } }],
      ['a script in waitForSelector', { options: { waitForSelector: 'a;alert(1)' } }],
      ['an out-of-range sectionLoadWaitTime', { options: { sectionLoadWaitTime: 30001 } }],
      ['a non-integer pageLoadTimeout', { options: { pageLoadTimeout: '1000' } }],
      ['a non-boolean enableJavascript', { options: { enableJavascript: 'false' } }],
      ['an unknown processingType', { processingType: '../import' }],
      ['an extra metaData key', { metaData: { siteId: 'SITE', importPath: '../x' } }],
      ['a negative maxScrapeAge', { maxScrapeAge: -1 }],
    ].forEach(([name, override]) => {
      it(`400s ${name} from a non-operator before any lookup or queueing`, async () => {
        const data = { ...baseContext.data, ...override };
        if (override.metaData) {
          data.metaData = { ...override.metaData, siteId: baseContext.data.metaData.siteId };
        }
        baseContext.data = data;
        const ctrl = await buildController();
        const response = await ctrl.createScrapeJob(baseContext);
        expect(response.status).to.equal(400);
        const { message } = await response.json();
        expect(message)
          .to.match(/^Invalid request: (options|metaData|processingType|maxScrapeAge)[ .]/);
        expect(message).to.not.include('../');
        expect(baseContext.dataAccess.Site.findById).to.not.have.been.called;
        expect(mockSqsClient.sendMessage).to.not.have.been.called;
      });
    });

    it('queues only the allowlisted fields of a site member\'s job', async () => {
      baseContext.data = {
        urls: ['https://www.okta.com/login'],
        metaData: { siteId: validSiteId },
        processingType: 'form',
        maxScrapeAge: 0,
        options: {
          enableAuthentication: true,
          enableJavascript: false,
          hideConsentBanners: true,
          pageLoadTimeout: 5000,
          waitForSelector: '#main.content',
          sectionLoadWaitTime: 2000,
          screenshotTypes: ['fullPage', 'thumbnail'],
        },
        // Not part of the request contract: dropped, never forwarded.
        auditData: { storagePrefix: '../x' },
      };
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(202);
      const sent = mockSqsClient.sendMessage.getCall(0).args[1];
      expect(sent.processingType).to.equal('form');
      expect(sent.maxScrapeAge).to.equal(0);
      expect(sent.metaData).to.deep.equal({ siteId: validSiteId });
      expect(sent.options).to.include({
        enableJavascript: false, hideConsentBanners: true, waitForSelector: '#main.content',
      });
      expect(sent.options.screenshotTypes).to.deep.equal(['fullPage', 'thumbnail']);
      expect(sent.options).to.not.have.property('enableAuthentication');
      expect(sent).to.not.have.property('auditData');
      expect(JSON.stringify(sent)).to.not.include('../x');
    });

    it('logs a rejected cross-origin URL by origin only (no credentials or path)', async () => {
      baseContext.data.urls = ['https://user:SENTINEL-pw@attacker.example.com/exfil?token=SENTINEL'];
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
      const logged = baseContext.log.warn.getCalls().map((call) => call.args.join(' ')).join('\n');
      expect(logged).to.include('https://attacker.example.com');
      expect(logged).to.not.include('SENTINEL');
    });

    it('400s on cross-origin URL when caller submits siteId for a different site', async () => {
      baseContext.data.urls = ['https://attacker.example.com/exfil'];
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
      expect(probeStub).to.not.have.been.called;
      expect(baseContext.log.warn).to.have.been.calledWithMatch(
        sinon.match(/Cross-origin URL rejected/),
      );
    });

    it('400s on cross-port URL even when hostname matches', async () => {
      baseContext.data.urls = ['https://www.okta.com:8443/admin'];
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
      expect(probeStub).to.not.have.been.called;
    });

    it('400s on HTTP-to-HTTPS downgrade (site is https, url is http)', async () => {
      baseContext.data.urls = ['http://www.okta.com/page'];
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
      expect(probeStub).to.not.have.been.called;
    });

    it('502s on unverified (promise authoring × non-AEM_CS delivery) before any token mint', async () => {
      mockSite.getAuthoringType = () => SiteModel.AUTHORING_TYPES.CS_CW;
      mockSite.getDeliveryType = () => SiteModel.DELIVERY_TYPES.OTHER;
      const retrieveStub = sinon.stub().resolves('should-not-be-called');
      const ctrl = await buildController({ retrievePageAuthentication: retrieveStub });
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(502);
      expect(retrieveStub).to.not.have.been.called;
      expect(mockSqsClient.sendMessage).to.not.have.been.called;
      expect(baseContext.log.warn).to.have.been.calledWithMatch(
        sinon.match(/not a verified scheme combination/),
      );
    });

    it('400s on malformed URL in auth flow', async () => {
      baseContext.data.urls = ['not://a valid url'];
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
    });

    it('400s when urls array is empty in auth flow', async () => {
      baseContext.data.urls = [];
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
    });

    it('omits customHeaders from the 202 response body', async () => {
      const ctrl = await buildController({
        retrievePageAuthentication: async () => 'resolved-token',
      });
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(202);
      const body = await response.json();
      // server-minted credential must not leak in the response, even though it
      // was forwarded to content-scraper via SQS.
      expect(body).to.not.have.property('customHeaders');
      expect(JSON.stringify(body)).to.not.include('resolved-token');
      // SQS message should still contain the Authorization header
      const sentBody = mockSqsClient.sendMessage.getCall(0).args[1];
      expect(sentBody.customHeaders.Authorization).to.equal('token resolved-token');
    });

    it('merges operator-supplied customHeaders, overriding Authorization', async () => {
      mockAccessControl.scrapeOperatorAccess.resolves({ allowed: true, reason: 'admin' });
      baseContext.data.customHeaders = {
        'X-Trace-Id': 'abc-123',
        Authorization: 'this-should-be-overridden',
      };
      const ctrl = await buildController({
        retrievePageAuthentication: async () => 'resolved-token',
      });
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(202);
      const sentBody = mockSqsClient.sendMessage.getCall(0).args[1];
      expect(sentBody.customHeaders).to.deep.equal({
        'X-Trace-Id': 'abc-123',
        Authorization: 'token resolved-token',
      });
    });

    it('always strips options.enableAuthentication from delegated payload', async () => {
      baseContext.data.options = { enableAuthentication: true, enableJavascript: true };
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(202);
      const sentBody = mockSqsClient.sendMessage.getCall(0).args[1];
      expect(sentBody.options).to.not.have.property('enableAuthentication');
      expect(sentBody.options.enableJavascript).to.equal(true);
    });

    it('returns 500 when SQS fails inside delegated job creation', async () => {
      baseContext.sqs.sendMessage = sandbox.stub().throws(new Error('queue down'));
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(500);
    });

    it('returns 400 when delegated scrapeClient rejects with Invalid request', async () => {
      // Drop the per-job URL cap so the underlying validator triggers the
      // 'Invalid request' branch from the auth-flow error handler.
      baseContext.data.urls = [
        'https://www.okta.com/page1',
        'https://www.okta.com/page2',
        'https://www.okta.com/page3',
        'https://www.okta.com/page4',
      ];
      const ctrl = await buildController();
      const response = await ctrl.createScrapeJob(baseContext);
      expect(response.status).to.equal(400);
    });
  });
});
