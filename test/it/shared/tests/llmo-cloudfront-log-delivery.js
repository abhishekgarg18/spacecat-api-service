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
import { STSClient, AssumeRoleCommand } from '@aws-sdk/client-sts';
import { CloudFrontEdgeClient } from '@adobe-aem-sites/spacecat-shared-tokowaka-client';
import {
  CloudWatchLogsClient, GetDeliverySourceCommand, DescribeDeliveriesCommand,
} from '@aws-sdk/client-cloudwatch-logs';

import {
  SITE_1_ID,
  SITE_3_ID,
  NON_EXISTENT_SITE_ID,
  ORG_1_IMS_ORG_ID,
} from '../seed-ids.js';
import {
  buildDeliverySourceName, buildDeliveryDestinationArn,
} from '../../../../src/support/cdn-log-delivery.js';

/**
 * Shared LLMO CloudFront CDN log-delivery endpoint tests.
 *
 * Endpoints under test (src/controllers/llmo/llmo-cloudfront.js):
 *   POST /sites/:siteId/llmo/cdn-onboard/cloudfront/log-delivery
 *   POST /sites/:siteId/llmo/cdn-onboard/cloudfront/log-rescan
 *
 * Both handlers validate credentials and run the LLMO-admin access gate before assuming the
 * connector role. Access/input cases short-circuit before AWS. The suffix-validation cases
 * exercise the real delivery helper over HTTP, with STS/CloudFront/CloudWatch clients stubbed
 * at their external boundaries. No live AWS requests are made. Coverage:
 *   - access control: 404 (site not found), 403 (no org access), 403 (not an LLMO admin)
 *   - request-body validation: 400 (bad/missing accountId, externalId, distributionId)
 *   - existing delivery suffix: valid no-op, actionable 400, per-distribution rescan failure
 *
 * Validation runs BEFORE the gate, so the 400 cases use the llmoAdmin persona with bad input,
 * while the 404/403 cases use VALID credentials so execution reaches the gate. None of these
 * requests proceeds to an AWS call.
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 */

// SITE_1 belongs to ORG_1 (the llmoAdmin/user tenancy); SITE_3 belongs to ORG_2 (denied).
const VALID_ACCOUNT_ID = '120569600543';
const VALID_EXTERNAL_ID = '7ff9518a-cf59-40b4-aa53-68a3cb2e24a5';
const VALID_DISTRIBUTION_ID = 'E2EXAMPLE123';
const validCreds = {
  accountId: VALID_ACCOUNT_ID,
  externalId: VALID_EXTERNAL_ID,
  distributionId: VALID_DISTRIBUTION_ID,
};

export default function llmoCloudFrontLogDeliveryTests(getHttpClient, resetData) {
  describe('LLMO CloudFront CDN log delivery', () => {
    before(() => resetData());

    // ── access control (valid creds → execution reaches the gate before any AWS call) ──

    describe('access control', () => {
      it('llmoAdmin: returns 404 for a non-existent site', async () => {
        const http = getHttpClient();
        const res = await http.llmoAdmin.post(
          `/sites/${NON_EXISTENT_SITE_ID}/llmo/cdn-onboard/cloudfront/log-delivery`,
          validCreds,
        );
        expect(res.status).to.equal(404);
      });

      it('llmoAdmin: returns 403 for a site in another org', async () => {
        const http = getHttpClient();
        const res = await http.llmoAdmin.post(
          `/sites/${SITE_3_ID}/llmo/cdn-onboard/cloudfront/log-delivery`,
          validCreds,
        );
        expect(res.status).to.equal(403);
      });

      it('user: returns 403 when the caller is not an LLMO administrator', async () => {
        const http = getHttpClient();
        const res = await http.user.post(
          `/sites/${SITE_1_ID}/llmo/cdn-onboard/cloudfront/log-delivery`,
          validCreds,
        );
        expect(res.status).to.equal(403);
      });

      it('admin: returns 403 — admin access does not grant the LLMO-admin role', async () => {
        const http = getHttpClient();
        const res = await http.admin.post(
          `/sites/${SITE_1_ID}/llmo/cdn-onboard/cloudfront/log-rescan`,
          { accountId: VALID_ACCOUNT_ID, externalId: VALID_EXTERNAL_ID },
        );
        expect(res.status).to.equal(403);
      });
    });

    // ── POST log-delivery — body validation runs before the gate / any external call ──

    describe('POST .../cloudfront/log-delivery', () => {
      const path = `/sites/${SITE_1_ID}/llmo/cdn-onboard/cloudfront/log-delivery`;

      it('returns 400 when accountId is not a 12-digit AWS account id', async () => {
        const http = getHttpClient();
        const res = await http.llmoAdmin.post(path, { ...validCreds, accountId: '123' });
        expect(res.status).to.equal(400);
      });

      it('returns 400 when distributionId is missing', async () => {
        const http = getHttpClient();
        const res = await http.llmoAdmin.post(path, { accountId: VALID_ACCOUNT_ID });
        expect(res.status).to.equal(400);
      });

      it('returns 400 when distributionId is not a valid CloudFront id', async () => {
        const http = getHttpClient();
        const res = await http.llmoAdmin.post(path, { ...validCreds, distributionId: 'bad id' });
        expect(res.status).to.equal(400);
      });
    });

    // ── POST log-rescan — accountId + externalId required (no distribution) ────────────

    describe('POST .../cloudfront/log-rescan', () => {
      const path = `/sites/${SITE_1_ID}/llmo/cdn-onboard/cloudfront/log-rescan`;

      it('returns 400 when accountId is not a 12-digit AWS account id', async () => {
        const http = getHttpClient();
        const res = await http.llmoAdmin.post(path, {
          accountId: '123', externalId: VALID_EXTERNAL_ID,
        });
        expect(res.status).to.equal(400);
      });
    });

    describe('existing delivery suffix validation over HTTP', () => {
      let sandbox;
      let originalDestinationAccount;
      let stsSend;
      let logsSend;
      let listDistributions;
      let deliveries;

      beforeEach(() => {
        sandbox = sinon.createSandbox();
        originalDestinationAccount = process.env.CDN_LOG_DELIVERY_DEST_ACCOUNT_ID;
        process.env.CDN_LOG_DELIVERY_DEST_ACCOUNT_ID = '111122223333';
        stsSend = sandbox.stub(STSClient.prototype, 'send').callsFake(async (command) => {
          if (command instanceof AssumeRoleCommand) {
            return {
              Credentials: {
                AccessKeyId: 'test-access-key',
                SecretAccessKey: 'test-secret',
                SessionToken: 'test-token',
              },
            };
          }
          throw new Error(`Unexpected STS command: ${command.constructor.name}`);
        });
        listDistributions = sandbox.stub(CloudFrontEdgeClient.prototype, 'listDistributions')
          .resolves([
            { id: VALID_DISTRIBUTION_ID, aliases: ['site1.example.com'] },
            { id: 'E2EXAMPLE456', aliases: ['site1.example.com'] },
          ]);
        deliveries = [VALID_DISTRIBUTION_ID, 'E2EXAMPLE456'].map((resourceId) => ({
          id: resourceId,
          deliverySourceName: buildDeliverySourceName({ imsOrgId: ORG_1_IMS_ORG_ID, resourceId }),
          deliveryDestinationArn: buildDeliveryDestinationArn({
            imsOrgId: ORG_1_IMS_ORG_ID, adobeAccountId: '111122223333',
          }),
          s3DeliveryConfiguration: { suffixPath: '/{yyyy}/{MM}/{dd}/{HH}' },
        }));
        logsSend = sandbox.stub(CloudWatchLogsClient.prototype, 'send').callsFake(async (command) => {
          if (command instanceof GetDeliverySourceCommand) {
            return {};
          }
          if (command instanceof DescribeDeliveriesCommand) {
            return { deliveries };
          }
          throw new Error(`Unexpected CloudWatch Logs mutation: ${command.constructor.name}`);
        });
      });

      afterEach(() => {
        sandbox.restore();
        if (originalDestinationAccount === undefined) {
          delete process.env.CDN_LOG_DELIVERY_DEST_ACCOUNT_ID;
        } else {
          process.env.CDN_LOG_DELIVERY_DEST_ACCOUNT_ID = originalDestinationAccount;
        }
      });

      const assertReadOnlyAwsCalls = () => {
        expect(stsSend.calledOnce).to.equal(true);
        expect(stsSend.firstCall.args[0]).to.be.instanceOf(AssumeRoleCommand);
        expect(stsSend.firstCall.args[0].input.ExternalId).to.equal(ORG_1_IMS_ORG_ID);
        expect(listDistributions.calledOnce).to.equal(true);
        expect(logsSend.called).to.equal(true);
        expect(logsSend.getCalls().every(({ args: [command] }) => (
          command instanceof GetDeliverySourceCommand
          || command instanceof DescribeDeliveriesCommand
        ))).to.equal(true);
      };

      it('returns 400 for a flat suffix without modifying the existing delivery', async () => {
        deliveries[0].s3DeliveryConfiguration.suffixPath = '';

        const res = await getHttpClient().llmoAdmin.post(`/sites/${SITE_1_ID}/llmo/cdn-onboard/cloudfront/log-delivery`, validCreds);

        expect(res.status).to.equal(400);
        expect(res.body.message).to.equal('DeliveryConfigurationMismatch');
        expect(logsSend.callCount).to.equal(2);
        assertReadOnlyAwsCalls();
      });

      it('keeps a valid hourly delivery as a successful no-op', async () => {
        const res = await getHttpClient().llmoAdmin.post(`/sites/${SITE_1_ID}/llmo/cdn-onboard/cloudfront/log-delivery`, validCreds);

        expect(res.status).to.equal(200);
        expect(res.body.created).to.equal(false);
        expect(res.body.alreadyExisted).to.equal(true);
        expect(logsSend.callCount).to.equal(2);
        assertReadOnlyAwsCalls();
      });

      it('reports the misconfigured delivery as failed while accepting the valid one', async () => {
        delete deliveries[0].s3DeliveryConfiguration.suffixPath;

        const res = await getHttpClient().llmoAdmin.post(`/sites/${SITE_1_ID}/llmo/cdn-onboard/cloudfront/log-rescan`, validCreds);

        expect(res.status).to.equal(200);
        expect(res.body).to.include({
          scanned: 2, created: 0, alreadyExisted: 1, failed: 1,
        });
        expect(res.body.distributions[0]).to.deep.equal({
          distributionId: VALID_DISTRIBUTION_ID, error: 'DeliveryConfigurationMismatch',
        });
        expect(res.body.distributions[1].alreadyExisted).to.equal(true);
        expect(logsSend.callCount).to.equal(4);
        assertReadOnlyAwsCalls();
      });
    });
  });
}
