/*
 * Copyright 2025 Adobe. All rights reserved.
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
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';

import ScrapeController from '../../src/controllers/scrape.js';
import AccessControlUtil from '../../src/support/access-control-util.js';

use(chaiAsPromised);

const TEST_SITE = {
  id: '0b4dcf79-fe5f-410b-b11f-641f0bf56da3',
  name: 'Test Site',
  getId: () => '0b4dcf79-fe5f-410b-b11f-641f0bf56da3',
  getBaseURL: () => 'https://example.com',
};

// Another tenant's site. Its objects exist in the same bucket.
const FOREIGN_SITE_ID = '9c1e0a43-5f2b-4c7d-8e6a-1b2c3d4e5f60';
const OWNED_KEY = `scrapes/${TEST_SITE.id}/test/path/file.txt`;
const JOB_ID = '7d3c9a1e-2b4f-4e6d-9a8b-0c1d2e3f4a5b';
const JOB_ARTIFACT_KEY = `prerender/scrapes/${JOB_ID}/products-chair/server-side.html`;

const TEST_FILE = {
  Key: 'scrapes/0b4dcf79-fe5f-410b-b11f-641f0bf56da3/foo/file1.txt',
  Size: 123,
  LastModified: '2024-01-01T00:00:00.000Z',
};

const TEST_FILE_RESPONSE = {
  name: 'file1.txt',
  type: 'txt',
  size: 123,
  lastModified: '2024-01-01T00:00:00.000Z',
  key: 'scrapes/0b4dcf79-fe5f-410b-b11f-641f0bf56da3/foo/file1.txt',
};

describe('ScrapeController', () => {
  let sandbox;
  let mockContext;
  let scrapeController;
  let requestContext;
  let mockDataAccess;
  let mockAccessControlUtil;
  let mockS3;

  beforeEach(() => {
    sandbox = sinon.createSandbox();

    mockDataAccess = {
      Site: {
        findById: sandbox.stub().resolves(TEST_SITE),
      },
      ScrapeJob: {
        findById: sandbox.stub().resolves(null),
      },
    };

    mockAccessControlUtil = {
      hasAccess: sandbox.stub().resolves(true),
      // A site member, not a scrape operator, unless a test says otherwise.
      scrapeOperatorAccess: sandbox.stub().resolves({ allowed: false, reason: 'not-operator' }),
    };

    mockS3 = {
      s3Client: {
        send: sandbox.stub().resolves({}),
      },
      GetObjectCommand: sandbox.stub(),
      HeadObjectCommand: sandbox.stub(),
      ListObjectsV2Command: sandbox.stub().callsFake((params) => ({ input: params })),
      getSignedUrl: sandbox.stub(),
    };

    sandbox.stub(AccessControlUtil, 'fromContext').returns(mockAccessControlUtil);

    mockContext = {
      s3: mockS3,
      log: {
        info: sandbox.stub(),
        warn: sandbox.stub(),
        error: sandbox.stub(),
      },
      env: {
        S3_SCRAPER_BUCKET: 'test-bucket',
      },
      dataAccess: mockDataAccess,
      attributes: {
        authInfo: new AuthInfo()
          .withType('jwt')
          .withProfile({ is_admin: true })
          .withAuthenticated(true),
      },
    };

    scrapeController = ScrapeController(mockContext);
    requestContext = {
      params: {
        siteId: TEST_SITE.id,
      },
      data: {
        key: OWNED_KEY,
      },
      dataAccess: mockDataAccess,
      attributes: {
        authInfo: new AuthInfo()
          .withType('jwt')
          .withScopes([{ name: 'admin' }])
          .withProfile({ is_admin: true })
          .withAuthenticated(true),
      },
    };
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('constructor', () => {
    it('should throw error when context is missing', () => {
      expect(() => ScrapeController()).to.throw('Context required');
    });
  });

  describe('getFileByKey', () => {
    it('should return a found response with a pre-signed URL without a HEAD check by default', async () => {
      const presignedUrl = 'https://test-bucket.s3.amazonaws.com/test/path/file.txt?signed=true';
      mockS3.getSignedUrl.resolves(presignedUrl);

      const response = await scrapeController.getFileByKey(requestContext);

      expect(response.status).to.equal(302);
      expect(response.headers.get('Location')).to.equal(presignedUrl);
      // Default (non-opt-in) callers - e.g. background "does this file exist yet"
      // probes - must not pay for the extra S3 round trip.
      expect(mockS3.s3Client.send).to.not.have.been.called;
      expect(mockS3.GetObjectCommand).to.have.been.calledWith({
        Bucket: 'test-bucket',
        Key: OWNED_KEY,
      });
      // Short-lived URL (LLMO-8475).
      expect(mockS3.getSignedUrl.getCall(0).args[2]).to.deep.equal({ expiresIn: 900 });
    });

    it('should HEAD-check the object and return a found response when verifyKeyExists=true', async () => {
      requestContext.data.verifyKeyExists = 'true';
      const presignedUrl = 'https://test-bucket.s3.amazonaws.com/test/path/file.txt?signed=true';
      mockS3.getSignedUrl.resolves(presignedUrl);

      const response = await scrapeController.getFileByKey(requestContext);

      expect(response.status).to.equal(302);
      expect(response.headers.get('Location')).to.equal(presignedUrl);
      expect(mockS3.HeadObjectCommand).to.have.been.calledWith({
        Bucket: 'test-bucket',
        Key: OWNED_KEY,
      });
      expect(mockS3.GetObjectCommand).to.have.been.calledWith({
        Bucket: 'test-bucket',
        Key: OWNED_KEY,
      });
    });

    it('should throw 400 error when key is missing', async () => {
      requestContext.data.key = null;

      try {
        await scrapeController.getFileByKey(requestContext);
        expect.fail('Should have thrown an error');
      } catch (err) {
        expect(err.message).to.equal('File key is required');
        expect(err.status).to.equal(400);
      }
    });

    it('should throw 404 error when site is not found', async () => {
      mockDataAccess.Site.findById.resolves(null);

      const response = await scrapeController.getFileByKey(requestContext);
      expect(response.status).to.equal(404);
      const error = await response.json();
      expect(error.message).to.equal('Site not found');
    });

    it('should throw 403 error when user has no access to site', async () => {
      mockAccessControlUtil.hasAccess.resolves(false);

      const response = await scrapeController.getFileByKey(requestContext);
      expect(response.status).to.equal(403);
      const error = await response.json();
      expect(error.message).to.equal('Only users belonging to the organization can get files');
    });

    it('should throw 404 error when file does not exist', async () => {
      const error = new Error('File not found');
      error.name = 'NoSuchKey';
      mockS3.getSignedUrl.rejects(error);

      try {
        await scrapeController.getFileByKey(requestContext);
        expect.fail('Should have thrown an error');
      } catch (err) {
        expect(err.message).to.equal('File not found');
        expect(err.status).to.equal(404);
      }

      expect(mockContext.log.error).to.have.been.calledOnce;
    });

    it('should return 404 when file does not exist and verifyKeyExists=true', async () => {
      requestContext.data.verifyKeyExists = 'true';
      const error = new Error('Not Found');
      error.name = 'NotFound';
      mockS3.s3Client.send.rejects(error);

      const response = await scrapeController.getFileByKey(requestContext);
      expect(response.status).to.equal(404);
      const body = await response.json();
      expect(body.message).to.equal('File not found');

      expect(mockContext.log.error).to.have.been.calledOnceWith(
        `FILE_NOT_FOUND siteId=${TEST_SITE.id} baseURL=${TEST_SITE.getBaseURL()} key=${requestContext.data.key}`,
      );
      expect(mockS3.getSignedUrl).to.not.have.been.called;
    });

    it('should return 404 when HEAD check fails with a 404 status code but a different error name', async () => {
      requestContext.data.verifyKeyExists = 'true';
      const error = new Error('Not Found');
      error.name = 'SomeOtherErrorName';
      error.$metadata = { httpStatusCode: 404 };
      mockS3.s3Client.send.rejects(error);

      const response = await scrapeController.getFileByKey(requestContext);
      expect(response.status).to.equal(404);
    });

    it('should deny a control-character key without logging it (log injection guard)', async () => {
      requestContext.data.verifyKeyExists = 'true';
      requestContext.data.key = `scrapes/${TEST_SITE.id}/foo\r\nFAKE_LOG_LINE injected=true\tbar`;

      const response = await scrapeController.getFileByKey(requestContext);

      expect(response.status).to.equal(403);
      expect(mockS3.HeadObjectCommand).to.not.have.been.called;
      expect(mockS3.getSignedUrl).to.not.have.been.called;
      const logged = mockContext.log.warn.getCalls().map((call) => call.args.join(' ')).join('\n');
      expect(logged).to.not.include('FAKE_LOG_LINE');
    });

    it('should log a warning and still return a pre-signed URL when the HEAD check fails for an unexpected reason and verifyKeyExists=true', async () => {
      requestContext.data.verifyKeyExists = 'true';
      mockS3.s3Client.send.rejects(new Error('Unexpected error'));
      const presignedUrl = 'https://test-bucket.s3.amazonaws.com/test/path/file.txt?signed=true';
      mockS3.getSignedUrl.resolves(presignedUrl);

      const response = await scrapeController.getFileByKey(requestContext);

      expect(response.status).to.equal(302);
      expect(response.headers.get('Location')).to.equal(presignedUrl);
      expect(mockContext.log.warn).to.have.been.calledOnce;
      expect(mockS3.getSignedUrl).to.have.been.called;
    });

    it('should throw 500 error on unexpected errors', async () => {
      mockS3.getSignedUrl.rejects(new Error('Unexpected error'));

      try {
        await scrapeController.getFileByKey(requestContext);
        expect.fail('Should have thrown an error');
      } catch (err) {
        expect(err.message).to.equal('Error occurred generating a pre-signed URL');
        expect(err.status).to.equal(500);
      }

      expect(mockContext.log.error).to.have.been.calledOnce;
    });

    // LLMO-8475 / LLMO-8513: the site ACL covers the site, not the object. A caller
    // with access to their own site must not get another site's object signed.
    describe('key ownership', () => {
      // No probe, read or signing of the REQUESTED key. Reading the authorized
      // site's own prerender status (to bind job-keyed artifacts) is allowed.
      const expectDeniedWithoutStorageAccess = (response) => {
        expect(response.status).to.equal(403);
        const requested = requestContext.data.key;
        expect(mockS3.HeadObjectCommand).to.not.have.been.called;
        expect(mockS3.GetObjectCommand.getCalls().map((call) => call.args[0].Key))
          .to.not.include(requested);
        expect(mockS3.getSignedUrl).to.not.have.been.called;
      };

      [
        ['another site\'s scrape', `scrapes/${FOREIGN_SITE_ID}/foreign-scrape/scrape.json`],
        ['another site\'s prerender status', `prerender/scrapes/${FOREIGN_SITE_ID}/status.json`],
        ['another site\'s import', `imports/${FOREIGN_SITE_ID}/report.json`],
        ['a look-alike site prefix', `scrapes/${TEST_SITE.id}x/scrape.json`],
        ['the bare site prefix', `scrapes/${TEST_SITE.id}`],
        ['a key without a site segment', 'scrapes/it-fixture/existing-file.txt'],
        ['an unknown family', `reports/${TEST_SITE.id}/x.json`],
        ['a dot segment', `scrapes/${TEST_SITE.id}/../${FOREIGN_SITE_ID}/scrape.json`],
        ['an empty segment', `scrapes/${TEST_SITE.id}//scrape.json`],
        ['a leading slash', `/scrapes/${TEST_SITE.id}/scrape.json`],
        ['a backslash', `scrapes/${TEST_SITE.id}\\..\\x.json`],
      ].forEach(([name, key]) => {
        ['true', undefined].forEach((verifyKeyExists) => {
          it(`denies ${name} (verifyKeyExists=${verifyKeyExists})`, async () => {
            requestContext.data.key = key;
            requestContext.data.verifyKeyExists = verifyKeyExists;
            expectDeniedWithoutStorageAccess(await scrapeController.getFileByKey(requestContext));
          });
        });
      });

      it('logs the denial without the raw key', async () => {
        requestContext.data.key = `scrapes/${FOREIGN_SITE_ID}/foreign-scrape/scrape.json`;
        await scrapeController.getFileByKey(requestContext);
        expect(mockContext.log.warn).to.have.been.calledOnce;
        const [message] = mockContext.log.warn.getCall(0).args;
        expect(message).to.include('[acl] Denied');
        expect(message).to.not.include(FOREIGN_SITE_ID);
        expect(message).to.not.include('scrape.json');
      });

      it('denies an over-long key', async () => {
        requestContext.data.key = `scrapes/${TEST_SITE.id}/${'a'.repeat(1100)}`;
        expectDeniedWithoutStorageAccess(await scrapeController.getFileByKey(requestContext));
      });

      ['imports', 'accessibility', 'prerender/scrapes'].forEach((family) => {
        it(`signs the site's own ${family} object`, async () => {
          requestContext.data.key = `${family}/${TEST_SITE.id}/status.json`;
          mockS3.getSignedUrl.resolves('https://signed.example.com/x');
          const response = await scrapeController.getFileByKey(requestContext);
          expect(response.status).to.equal(302);
        });
      });

      // A suggestion's `data` is caller-writable, and a job's base URL names only a
      // host that several sites may share, so neither alone ties a job to a site.
      describe('artifacts keyed by scrape job', () => {
        const STATUS_KEY = `prerender/scrapes/${TEST_SITE.id}/status.json`;
        const OTHER_JOB_ID = '0f9e8d7c-6b5a-4c3d-8e2f-1a0b9c8d7e6f';
        const jobWithBaseURL = (baseURL) => ({ getBaseURL: () => baseURL });
        const statusRecording = (status) => {
          mockS3.s3Client.send.resolves({
            Body: { transformToString: async () => JSON.stringify(status) },
          });
        };

        beforeEach(() => {
          requestContext.data.key = JOB_ARTIFACT_KEY;
          mockS3.getSignedUrl.resolves('https://signed.example.com/x');
          mockDataAccess.ScrapeJob.findById.withArgs(JOB_ID)
            .resolves(jobWithBaseURL('https://example.com'));
          statusRecording({ scrapeJobId: OTHER_JOB_ID, pages: [{ scrapeJobId: JOB_ID }, null] });
        });

        describe('site member', () => {
          it('signs a prerender artifact of a job the site\'s own prerender status records', async () => {
            const response = await scrapeController.getFileByKey(requestContext);
            expect(response.status).to.equal(302);
            expect(mockS3.GetObjectCommand).to.have.been.calledWith({
              Bucket: 'test-bucket', Key: STATUS_KEY,
            });
            expect(mockDataAccess.ScrapeJob.findById).to.have.been.calledOnceWith(JOB_ID);
          });

          it('accepts the job id recorded at the top level of the status', async () => {
            statusRecording({ scrapeJobId: JOB_ID });
            const response = await scrapeController.getFileByKey(requestContext);
            expect(response.status).to.equal(302);
          });

          it('matches the job base URL the way the scrape client derives it (www, case)', async () => {
            mockDataAccess.Site.findById.resolves({
              ...TEST_SITE,
              getBaseURL: () => 'https://WWW.Example.com/en/',
            });
            const response = await scrapeController.getFileByKey(requestContext);
            expect(response.status).to.equal(302);
          });

          // Review finding: two sites on one host (other paths, other orgs) must not
          // reach each other's job artifacts. The job is on this site's host, but
          // this site's status does not record it.
          it('denies a job on the same host that the site\'s status does not record', async () => {
            statusRecording({ scrapeJobId: OTHER_JOB_ID, pages: [{ scrapeJobId: OTHER_JOB_ID }] });
            expectDeniedWithoutStorageAccess(await scrapeController.getFileByKey(requestContext));
            expect(mockS3.GetObjectCommand).to.have.been.calledWith({
              Bucket: 'test-bucket', Key: STATUS_KEY,
            });
            expect(mockDataAccess.ScrapeJob.findById).to.not.have.been.called;
            expect(mockContext.log.warn).to.have.been.calledWithMatch(
              /reason=job-not-in-site-status siteId=\S+ operator=not-operator clientId=n\/a consumerId=n\/a/,
            );
          });

          // Throttling or an outage must not look like a permanent 403; it still
          // fails closed.
          it('answers a retryable 503 when the status cannot be fetched', async () => {
            mockS3.s3Client.send.rejects(Object.assign(new Error('slow down'), { name: 'SlowDown' }));
            const response = await scrapeController.getFileByKey(requestContext);
            expect(response.status).to.equal(503);
            expect(response.headers.get('retry-after')).to.equal('5');
            expect(mockDataAccess.ScrapeJob.findById).to.not.have.been.called;
            expect(mockS3.HeadObjectCommand).to.not.have.been.called;
            expect(mockS3.getSignedUrl).to.not.have.been.called;
          });

          // Same as an unreadable status: retryable, and still fails closed.
          it('answers a retryable 503 when the job lookup fails', async () => {
            mockDataAccess.ScrapeJob.findById.withArgs(JOB_ID).rejects(new Error('db down'));
            const response = await scrapeController.getFileByKey(requestContext);
            expect(response.status).to.equal(503);
            expect(response.headers.get('retry-after')).to.equal('5');
            expect(response.headers.get('x-error'))
              .to.equal('Could not verify file ownership; retry later');
            expect(mockContext.log.error).to.have.been.calledWithMatch(/Could not look up scrape job/);
            expect(mockS3.getSignedUrl).to.not.have.been.called;
          });

          it('denies a non-prerender job artifact without reading anything', async () => {
            requestContext.data.key = `scrapes/${JOB_ID}/products/chair/scrape.json`;
            expectDeniedWithoutStorageAccess(await scrapeController.getFileByKey(requestContext));
            expect(mockS3.s3Client.send).to.not.have.been.called;
            expect(mockDataAccess.ScrapeJob.findById).to.not.have.been.called;
          });

          it('denies when the recorded job is not on the site\'s host', async () => {
            mockDataAccess.ScrapeJob.findById.withArgs(JOB_ID)
              .resolves(jobWithBaseURL('https://foreign-tenant.example.org'));
            expectDeniedWithoutStorageAccess(await scrapeController.getFileByKey(requestContext));
            expect(mockContext.log.warn).to.have.been.calledWithMatch(/reason=job-host-mismatch/);
          });

          it('denies a recorded job when the site has an invalid base URL', async () => {
            mockDataAccess.Site.findById.resolves({ ...TEST_SITE, getBaseURL: () => 'not a url' });
            expectDeniedWithoutStorageAccess(await scrapeController.getFileByKey(requestContext));
          });

          it('denies when the site has no prerender status, without a warning', async () => {
            mockS3.s3Client.send.rejects(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));
            expectDeniedWithoutStorageAccess(await scrapeController.getFileByKey(requestContext));
            expect(mockContext.log.warn.getCalls().map((call) => call.args[0]).join('\n'))
              .to.not.include('Could not read prerender status');
          });

          it('denies, and warns without the key, when the status cannot be read', async () => {
            mockS3.s3Client.send.resolves({ Body: { transformToString: async () => 'not json' } });
            expectDeniedWithoutStorageAccess(await scrapeController.getFileByKey(requestContext));
            const logged = mockContext.log.warn.getCalls().map((call) => call.args[0]).join('\n');
            expect(logged).to.include('Could not read prerender status');
            expect(logged).to.not.include(JOB_ID);
          });

          it('ignores a status without a page list', async () => {
            statusRecording({ scrapeJobId: OTHER_JOB_ID, pages: 'unexpected' });
            expectDeniedWithoutStorageAccess(await scrapeController.getFileByKey(requestContext));
          });
        });

        describe('scrape operator', () => {
          beforeEach(() => {
            mockAccessControlUtil.scrapeOperatorAccess.resolves({ allowed: true, reason: 'admin' });
          });

          it('signs a scrape result of a job on the site\'s host, without the status', async () => {
            requestContext.data.key = `scrapes/${JOB_ID}/products/chair/scrape.json`;
            const response = await scrapeController.getFileByKey(requestContext);
            expect(response.status).to.equal(302);
            expect(mockS3.s3Client.send).to.not.have.been.called;
            expect(mockAccessControlUtil.scrapeOperatorAccess)
              .to.have.been.calledWith({ read: true });
          });

          // Operators may read every scrape job, and their jobs may scrape third-party
          // hosts (Brand Claims fact checking), so the site's host does not bind them.
          it('signs an artifact of a job on another host', async () => {
            requestContext.data.key = `scrapes/${JOB_ID}/products/chair/scrape.json`;
            mockDataAccess.ScrapeJob.findById.withArgs(JOB_ID)
              .resolves(jobWithBaseURL('https://third-party.example.org'));
            const response = await scrapeController.getFileByKey(requestContext);
            expect(response.status).to.equal(302);
            expect(mockDataAccess.ScrapeJob.findById).to.have.been.calledOnceWith(JOB_ID);
          });

          it('denies a job key that names no scrape job', async () => {
            mockDataAccess.ScrapeJob.findById.withArgs(JOB_ID).resolves(null);
            expectDeniedWithoutStorageAccess(await scrapeController.getFileByKey(requestContext));
          });

          // Pinned: a failed job lookup is a server error (500 via the router), not a
          // silent allow or deny.
          it('answers a retryable 503 when the job lookup fails', async () => {
            mockDataAccess.ScrapeJob.findById.withArgs(JOB_ID).rejects(new Error('db down'));
            const response = await scrapeController.getFileByKey(requestContext);
            expect(response.status).to.equal(503);
            expect(mockS3.getSignedUrl).to.not.have.been.called;
          });
        });

        // Review finding (round 3): this route only requires `site:read`, so an S2S
        // credential must not be enough to reach every job artifact on the host. The
        // real access predicate runs here; only the site ACL is stubbed.
        describe('S2S consumer', () => {
          const s2sContextWith = (capabilities) => {
            AccessControlUtil.fromContext.callThrough();
            sandbox.stub(AccessControlUtil.prototype, 'hasAccess').resolves(true);
            Object.assign(mockDataAccess, {
              Consumer: {
                findByClientIdAndImsOrgId: sandbox.stub().resolves({
                  getId: () => 'consumer-1',
                  getCapabilities: () => capabilities,
                  getStatus: () => 'ACTIVE',
                  isRevoked: () => false,
                }),
              },
              Entitlement: {},
              TrialUser: {},
              OrganizationIdentityProvider: {},
            });
            return {
              ...mockContext,
              pathInfo: { method: 'GET', suffix: `/sites/${TEST_SITE.id}/files`, headers: {} },
              attributes: {
                authInfo: new AuthInfo().withType('jwt')
                  .withProfile({ is_s2s_consumer: true }).withAuthenticated(true),
              },
              s2sConsumer: {
                getClientId: () => 'client-1',
                getImsOrgId: () => 'AAA111111111111111111111@AdobeOrg',
              },
              params: requestContext.params,
              data: requestContext.data,
            };
          };

          beforeEach(() => {
            // A co-host job: on the site's host, not in the site's status.
            statusRecording({ scrapeJobId: OTHER_JOB_ID });
          });

          it('denies a co-host job artifact to a consumer holding only site:read', async () => {
            const context = s2sContextWith(['site:read']);
            expectDeniedWithoutStorageAccess(await ScrapeController(context).getFileByKey(context));
            expect(mockDataAccess.Consumer.findByClientIdAndImsOrgId).to.have.been.calledOnce;
            expect(mockDataAccess.ScrapeJob.findById).to.not.have.been.called;
            // The denial log names the consumer, so an S2S 403 can be traced.
            expect(mockContext.log.warn).to.have.been.calledWithMatch(
              /operator=missing-capability clientId=client-1 consumerId=consumer-1/,
            );
          });

          it('signs it for a consumer holding scrapeJob:read', async () => {
            const context = s2sContextWith(['site:read', 'scrapeJob:read']);
            const response = await ScrapeController(context).getFileByKey(context);
            expect(response.status).to.equal(302);
            expect(mockS3.s3Client.send).to.not.have.been.called;
          });

          // Regression: Brand Claims fact checking (DRS) scrapes third-party pages and
          // downloads them through a customer site; job-host-mismatch blocked it.
          it('signs a third-party job artifact for a consumer holding scrapeJob:read', async () => {
            requestContext.data.key = `scrapes/${JOB_ID}/page/scrape.json`;
            mockDataAccess.ScrapeJob.findById.withArgs(JOB_ID)
              .resolves(jobWithBaseURL('https://third-party.example.org'));
            const context = s2sContextWith(['site:read', 'scrapeJob:read']);
            const response = await ScrapeController(context).getFileByKey(context);
            expect(response.status).to.equal(302);
          });

          it('denies a third-party job artifact to a consumer holding only site:read', async () => {
            requestContext.data.key = `scrapes/${JOB_ID}/page/scrape.json`;
            mockDataAccess.ScrapeJob.findById.withArgs(JOB_ID)
              .resolves(jobWithBaseURL('https://third-party.example.org'));
            const context = s2sContextWith(['site:read']);
            expectDeniedWithoutStorageAccess(await ScrapeController(context).getFileByKey(context));
            expect(mockDataAccess.ScrapeJob.findById).to.not.have.been.called;
          });
        });

        it('denies an upper-case job id without a lookup (keys are case-sensitive)', async () => {
          requestContext.data.key = JOB_ARTIFACT_KEY.toUpperCase().replace('PRERENDER/SCRAPES', 'prerender/scrapes');
          expectDeniedWithoutStorageAccess(await scrapeController.getFileByKey(requestContext));
          expect(mockDataAccess.ScrapeJob.findById).to.not.have.been.called;
        });

        it('denies a job key with nothing after the job id', async () => {
          requestContext.data.key = `scrapes/${JOB_ID}`;
          expectDeniedWithoutStorageAccess(await scrapeController.getFileByKey(requestContext));
          expect(mockDataAccess.ScrapeJob.findById).to.not.have.been.called;
        });
      });
    });
  });

  describe('listScrapedContentFiles', () => {
    const testCases = [
      {
        name: 'rootOnly true',
        data: { rootOnly: 'true' },
        expectedParams: { Delimiter: '/' },
      },
      {
        name: 'rootOnly false',
        data: {},
        expectedParams: {},
        checkParams: (params) => {
          expect(params).to.not.have.property('Delimiter');
        },
      },
      {
        name: 'with pageToken',
        data: { pageToken: 'abc123' },
        expectedParams: { ContinuationToken: 'abc123' },
      },
      {
        name: 'with path',
        data: { path: 'some/path' },
        expectedParams: {},
        checkPrefix: (prefix) => expect(prefix).to.equal(`scrapes/${TEST_SITE.id}/some/path/`),
      },
    ];

    beforeEach(() => {
      mockS3.s3Client.send.resolves({
        Contents: [TEST_FILE],
        NextContinuationToken: 'next-token',
      });
    });

    it('returns files with presigned URLs and nextPageToken', async () => {
      const response = await scrapeController.listScrapedContentFiles({
        ...requestContext,
        params: { ...requestContext.params, type: 'scrapes' },
        data: { path: 'foo/' },
      });

      const data = await response.json();
      expect(response.status).to.equal(200);
      expect(data).to.have.property('items').that.deep.equals([TEST_FILE_RESPONSE]);
      expect(data).to.have.property('nextPageToken', 'next-token');
    });

    it('returns 404 when site is not found', async () => {
      mockDataAccess.Site.findById.resolves(null);
      const response = await scrapeController.listScrapedContentFiles({
        ...requestContext,
        params: { ...requestContext.params, type: 'scrapes' },
      });

      expect(response.status).to.equal(404);
      const error = await response.json();
      expect(error.message).to.equal('Site not found');
    });

    it('returns 403 when user has no access to site', async () => {
      mockAccessControlUtil.hasAccess.resolves(false);
      const response = await scrapeController.listScrapedContentFiles({
        ...requestContext,
        params: { ...requestContext.params, type: 'scrapes' },
      });

      expect(response.status).to.equal(403);
      const error = await response.json();
      expect(error.message).to.equal('Only users belonging to the organization can get scraped content files');
    });

    it('handles validation errors', async () => {
      // Test missing siteId
      let response = await scrapeController.listScrapedContentFiles({
        ...requestContext,
        params: { type: 'scrapes' },
      });
      expect(response.status).to.equal(400);
      let error = await response.json();
      expect(error).to.have.property('message', 'Site ID required');

      // Test invalid type
      response = await scrapeController.listScrapedContentFiles({
        ...requestContext,
        params: { siteId: TEST_SITE.id, type: 'invalid' },
      });
      error = await response.json();
      expect(error).to.have.property('message').that.includes('Type must be either');
    });

    it('handles empty responses and errors', async () => {
      // Test empty response
      mockS3.s3Client.send.resolves({ Contents: [], NextContinuationToken: undefined });
      let response = await scrapeController.listScrapedContentFiles({
        ...requestContext,
        params: { ...requestContext.params, type: 'scrapes' },
      });
      let data = await response.json();
      expect(data).to.deep.equal({ items: [], nextPageToken: null });

      // Test undefined Contents
      mockS3.s3Client.send.resolves({ NextContinuationToken: undefined });
      response = await scrapeController.listScrapedContentFiles({
        ...requestContext,
        params: { ...requestContext.params, type: 'scrapes' },
      });
      data = await response.json();
      expect(data).to.deep.equal({ items: [], nextPageToken: null });

      // Test S3 error
      mockS3.s3Client.send.rejects(new Error('S3 error'));
      await expect(scrapeController.listScrapedContentFiles({
        ...requestContext,
        params: { ...requestContext.params, type: 'scrapes' },
      })).to.be.rejectedWith('S3 error');
    });

    it('handles S3 parameter variations', async () => {
      for (const testCase of testCases) {
        // Reset the mock before each test case
        mockS3.s3Client.send.reset();
        mockS3.s3Client.send.resolves({
          Contents: [TEST_FILE],
          NextContinuationToken: 'next-token',
        });

        // eslint-disable-next-line no-await-in-loop
        const response = await scrapeController.listScrapedContentFiles({
          ...requestContext,
          params: { ...requestContext.params, type: 'scrapes' },
          data: testCase.data,
        });

        expect(response.status).to.equal(200);
        // eslint-disable-next-line no-await-in-loop
        const data = await response.json();
        expect(data).to.have.property('items');

        // Verify S3 parameters
        const s3Call = mockS3.s3Client.send.getCall(0);
        const params = s3Call.args[0].input;
        // Check expected parameters
        const expectedParams = testCase.expectedParams || {};
        for (const [key, value] of Object.entries(expectedParams)) {
          expect(params).to.have.property(key, value);
        }

        if (testCase.checkParams) {
          testCase.checkParams(params);
        }

        if (testCase.checkPrefix) {
          testCase.checkPrefix(params.Prefix);
        }
      }
    });

    it('handles undefined context.params', async () => {
      const response = await scrapeController.listScrapedContentFiles({
        ...requestContext,
        params: undefined,
      });

      expect(response.status).to.equal(400);
      const error = await response.json();
      expect(error).to.have.property('message', 'Site ID required');
    });

    it('handles context.data undefined (should default to empty object and path to empty string)', async () => {
      mockS3.s3Client.send.reset();
      mockS3.s3Client.send.resolves({
        Contents: [TEST_FILE],
        NextContinuationToken: 'next-token',
      });
      const response = await scrapeController.listScrapedContentFiles({
        ...requestContext,
        params: { ...requestContext.params, type: 'scrapes' },
        data: undefined,
      });
      const data = await response.json();
      expect(response.status).to.equal(200);
      expect(data).to.have.property('items');
      const s3Call = mockS3.s3Client.send.getCall(0);
      expect(s3Call.args[0].input.Prefix).to.equal(`scrapes/${TEST_SITE.id}/`);
    });

    it('handles context.data present but path undefined (should default path to empty string)', async () => {
      mockS3.s3Client.send.reset();
      mockS3.s3Client.send.resolves({
        Contents: [TEST_FILE],
        NextContinuationToken: 'next-token',
      });
      const response = await scrapeController.listScrapedContentFiles({
        ...requestContext,
        params: { ...requestContext.params, type: 'scrapes' },
        data: {},
      });
      const data = await response.json();
      expect(response.status).to.equal(200);
      expect(data).to.have.property('items');
      const s3Call = mockS3.s3Client.send.getCall(0);
      expect(s3Call.args[0].input.Prefix).to.equal(`scrapes/${TEST_SITE.id}/`);
    });
  });

  describe('getMetadata', () => {
    const mockScrapeData = {
      scrapeResult: {
        tags: {
          title: 'Test Page Title',
          description: 'Test page description for SEO',
          h1: ['Main Heading'],
        },
      },
    };

    beforeEach(() => {
      mockS3.s3Client.send.resolves({
        Body: {
          transformToString: sinon.stub().resolves(JSON.stringify(mockScrapeData)),
        },
      });
    });

    it('should return metadata for the homepage when no path is provided', async () => {
      const response = await scrapeController.getMetadata({
        ...requestContext,
        data: {},
      });

      expect(response.status).to.equal(200);
      const data = await response.json();
      expect(data).to.deep.equal({
        title: 'Test Page Title',
        description: 'Test page description for SEO',
        h1: ['Main Heading'],
      });

      const s3Args = mockS3.GetObjectCommand.getCall(0).args[0];
      expect(s3Args).to.deep.equal({
        Bucket: 'test-bucket',
        Key: `scrapes/${TEST_SITE.id}/scrape.json`,
      });
    });

    it('should return metadata for a specific page path', async () => {
      const response = await scrapeController.getMetadata({
        ...requestContext,
        data: { path: '/products/item' },
      });

      expect(response.status).to.equal(200);
      const data = await response.json();
      expect(data.title).to.equal('Test Page Title');

      const s3Args = mockS3.GetObjectCommand.getCall(0).args[0];
      expect(s3Args).to.deep.equal({
        Bucket: 'test-bucket',
        Key: `scrapes/${TEST_SITE.id}/products/item/scrape.json`,
      });
    });

    it('should strip trailing slash from path', async () => {
      await scrapeController.getMetadata({
        ...requestContext,
        data: { path: '/about/' },
      });

      const s3Args = mockS3.GetObjectCommand.getCall(0).args[0];
      expect(s3Args).to.deep.equal({
        Bucket: 'test-bucket',
        Key: `scrapes/${TEST_SITE.id}/about/scrape.json`,
      });
    });

    it('should return 404 when site is not found', async () => {
      mockDataAccess.Site.findById.resolves(null);

      const response = await scrapeController.getMetadata(requestContext);
      expect(response.status).to.equal(404);
      const error = await response.json();
      expect(error.message).to.equal('Site not found');
    });

    it('should return 403 when user has no access', async () => {
      mockAccessControlUtil.hasAccess.resolves(false);

      const response = await scrapeController.getMetadata(requestContext);
      expect(response.status).to.equal(403);
      const error = await response.json();
      expect(error.message).to.equal('Only users belonging to the organization can access site metadata');
    });

    it('should return 400 when siteId is invalid', async () => {
      const response = await scrapeController.getMetadata({
        ...requestContext,
        params: { siteId: 'invalid' },
      });
      expect(response.status).to.equal(400);
      const error = await response.json();
      expect(error.message).to.equal('Site ID required');
    });

    it('should return 404 when no scraped data exists in S3', async () => {
      const error = new Error('Not found');
      error.name = 'NoSuchKey';
      mockS3.s3Client.send.rejects(error);

      const response = await scrapeController.getMetadata({
        ...requestContext,
        data: {},
      });

      expect(response.status).to.equal(404);
      const body = await response.json();
      expect(body.message).to.equal('No scraped data found for the requested page');
    });

    it('should return 404 when scrapeResult has no tags', async () => {
      mockS3.s3Client.send.resolves({
        Body: {
          transformToString: sinon.stub().resolves(JSON.stringify({ scrapeResult: {} })),
        },
      });

      const response = await scrapeController.getMetadata({
        ...requestContext,
        data: {},
      });

      expect(response.status).to.equal(404);
      const body = await response.json();
      expect(body.message).to.equal('No metadata found for the requested page');
    });

    it('should return 500 on unexpected S3 errors', async () => {
      mockS3.s3Client.send.rejects(new Error('Connection timeout'));

      const response = await scrapeController.getMetadata({
        ...requestContext,
        data: {},
      });

      expect(response.status).to.equal(500);
      expect(mockContext.log.error.called).to.be.true;
    });

    it('should handle missing fields gracefully', async () => {
      mockS3.s3Client.send.resolves({
        Body: {
          transformToString: sinon.stub().resolves(JSON.stringify({
            scrapeResult: { tags: { title: 'Only Title' } },
          })),
        },
      });

      const response = await scrapeController.getMetadata({
        ...requestContext,
        data: {},
      });

      expect(response.status).to.equal(200);
      const data = await response.json();
      expect(data).to.deep.equal({
        title: 'Only Title',
        description: null,
        h1: null,
      });
    });

    it('should return null for empty string tag values', async () => {
      mockS3.s3Client.send.resolves({
        Body: {
          transformToString: sinon.stub().resolves(JSON.stringify({
            scrapeResult: { tags: { title: '', description: '', h1: '' } },
          })),
        },
      });

      const response = await scrapeController.getMetadata({
        ...requestContext,
        data: {},
      });

      expect(response.status).to.equal(200);
      const data = await response.json();
      expect(data).to.deep.equal({
        title: null,
        description: null,
        h1: null,
      });
    });

    it('should default to empty object when context.data is undefined', async () => {
      const response = await scrapeController.getMetadata({
        ...requestContext,
        data: undefined,
      });

      expect(response.status).to.equal(200);
      const s3Args = mockS3.GetObjectCommand.getCall(0).args[0];
      expect(s3Args).to.deep.equal({
        Bucket: 'test-bucket',
        Key: `scrapes/${TEST_SITE.id}/scrape.json`,
      });
    });
  });
});
