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

import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';
import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import AccessControlUtil from '../../../src/support/access-control-util.js';
import { EntitlementDenialError } from '../../../src/support/entitlement-denial-error.js';
import {
  handleIndustryPromptLibrary,
  INDUSTRY_PROMPT_LIBRARY_KEY,
  INDUSTRY_PROMPT_LIBRARY_URL_TTL_SECONDS,
} from '../../../src/controllers/llmo/industry-prompt-library.js';

use(sinonChai);

const ORG_ID = '9033554c-de8a-44ac-a356-09b51af8cc28';
const IMS_ORG_ID = '1234567890ABCDEF12345678@AdobeOrg';
const OTHER_IMS_ORG_ID = 'ABCDEF1234567890ABCDEF12@AdobeOrg';
const PRESIGNED_URL = 'https://bucket.s3.amazonaws.com/signed?X-Amz-Signature=abc';

describe('Industry Prompt Library handler', () => {
  let sandbox;
  let log;
  let s3;
  let organization;
  let Organization;

  const memberAuth = (imsOrgId = IMS_ORG_ID) => new AuthInfo()
    .withType('jwt')
    .withAuthenticated(true)
    .withProfile({ user_id: 'member', tenants: [{ id: imsOrgId.split('@')[0] }] });

  const buildContext = ({
    authInfo = memberAuth(), product = 'LLMO', params, facs,
  } = {}) => ({
    log,
    s3,
    params: params ?? { spaceCatId: ORG_ID },
    attributes: { authInfo, ...(facs ? { facs } : {}) },
    pathInfo: {
      method: 'GET',
      suffix: `/v2/orgs/${ORG_ID}/prompt-library/industry`,
      headers: product ? { 'x-product': product } : {},
    },
    dataAccess: { Organization },
  });

  // Real AccessControlUtil: org membership, the x-product check and the admin bypass are the
  // production code. Only the entitlement lookup (Tier service) is stubbed.
  const accessFor = (context, { entitled = true } = {}) => {
    const util = AccessControlUtil.fromContext(context);
    const validate = sandbox.stub(util, 'validateEntitlement');
    if (entitled) {
      validate.resolves();
    } else {
      validate.rejects(new EntitlementDenialError('Missing entitlement for organization'));
    }
    return util;
  };

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    log = {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    };
    s3 = {
      s3Client: {},
      s3Bucket: 'spacecat-test-bucket',
      getSignedUrl: sandbox.stub().resolves(PRESIGNED_URL),
      GetObjectCommand: function GetObjectCommand(input) {
        this.input = input;
      },
    };
    organization = {
      constructor: { ENTITY_NAME: 'Organization' },
      getId: () => ORG_ID,
      getImsOrgId: () => IMS_ORG_ID,
    };
    Organization = { findById: sandbox.stub().resolves(organization) };
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('presigns the constant key for an entitled org member', async () => {
    const now = Date.UTC(2026, 10, 19, 12, 0, 0);
    sandbox.useFakeTimers({ now, toFake: ['Date'] });
    const context = buildContext();
    const response = await handleIndustryPromptLibrary(context, accessFor(context));

    expect(response.status).to.equal(200);
    expect(response.headers.get('cache-control')).to.equal('private, no-store');
    const body = await response.json();
    expect(body.presignedUrl).to.equal(PRESIGNED_URL);
    expect(body.expiresAt)
      .to.equal(new Date(now + INDUSTRY_PROMPT_LIBRARY_URL_TTL_SECONDS * 1000).toISOString());

    expect(Organization.findById).to.have.been.calledOnceWith(ORG_ID);
    expect(s3.getSignedUrl).to.have.been.calledOnce;
    const [client, command, options] = s3.getSignedUrl.firstCall.args;
    expect(client).to.equal(s3.s3Client);
    expect(command.input).to.deep.equal({
      Bucket: 'spacecat-test-bucket',
      Key: INDUSTRY_PROMPT_LIBRARY_KEY,
    });
    expect(options).to.deep.equal({ expiresIn: INDUSTRY_PROMPT_LIBRARY_URL_TTL_SECONDS });
    expect(INDUSTRY_PROMPT_LIBRARY_URL_TTL_SECONDS).to.be.at.most(15 * 60);
  });

  it('ignores caller-supplied key, bucket and prefix parameters', async () => {
    const context = {
      ...buildContext({
        params: {
          spaceCatId: ORG_ID, key: 'other/secret.json', bucket: 'other', prefix: '../',
        },
      }),
      data: { key: 'other/secret.json', Bucket: 'other-bucket', prefix: 'workspace/' },
    };
    const response = await handleIndustryPromptLibrary(context, accessFor(context));

    expect(response.status).to.equal(200);
    expect(s3.getSignedUrl.firstCall.args[1].input).to.deep.equal({
      Bucket: 'spacecat-test-bucket',
      Key: INDUSTRY_PROMPT_LIBRARY_KEY,
    });
  });

  it('allows an admin without a product header or an entitlement lookup', async () => {
    const authInfo = new AuthInfo().withType('jwt').withAuthenticated(true)
      .withProfile({ user_id: 'admin', is_admin: true });
    const context = buildContext({ authInfo, product: null });
    const util = accessFor(context);
    const response = await handleIndustryPromptLibrary(context, util);

    expect(response.status).to.equal(200);
    expect(s3.getSignedUrl).to.have.been.calledOnce;
    expect(util.validateEntitlement).to.not.have.been.called;
  });

  it('returns 400 for a non-UUID organization id without any lookup', async () => {
    const context = buildContext({ params: { spaceCatId: 'not-a-uuid' } });
    const response = await handleIndustryPromptLibrary(context, accessFor(context));

    expect(response.status).to.equal(400);
    expect(Organization.findById).to.not.have.been.called;
    expect(s3.getSignedUrl).to.not.have.been.called;
  });

  it('returns 404 for an unknown organization', async () => {
    Organization.findById.resolves(null);
    const context = buildContext();
    const response = await handleIndustryPromptLibrary(context, accessFor(context));

    expect(response.status).to.equal(404);
    expect(s3.getSignedUrl).to.not.have.been.called;
  });

  it('returns 403 for a member of another organization', async () => {
    const context = buildContext({ authInfo: memberAuth(OTHER_IMS_ORG_ID) });
    const response = await handleIndustryPromptLibrary(context, accessFor(context));

    expect(response.status).to.equal(403);
    expect((await response.json()).message).to.equal(
      'Only users belonging to the organization can download the Industry Prompt Library',
    );
    expect(s3.getSignedUrl).to.not.have.been.called;
  });

  it('returns 403 when the x-product header is not LLMO', async () => {
    const context = buildContext({ product: 'ASO' });
    const response = await handleIndustryPromptLibrary(context, accessFor(context));

    expect(response.status).to.equal(403);
    expect((await response.json()).message).to.equal(
      'LLMO access is required to download the Industry Prompt Library',
    );
    expect(s3.getSignedUrl).to.not.have.been.called;
  });

  it('returns 403 when the organization has no LLMO entitlement', async () => {
    const context = buildContext();
    const response = await handleIndustryPromptLibrary(
      context,
      accessFor(context, { entitled: false }),
    );

    expect(response.status).to.equal(403);
    expect((await response.json()).message).to.equal(
      'LLMO access is required to download the Industry Prompt Library',
    );
    expect(s3.getSignedUrl).to.not.have.been.called;
  });

  it('returns 403 when FACS defers and the member lacks llmo/can_view', async () => {
    const context = buildContext({ facs: { enabled: true } });
    const response = await handleIndustryPromptLibrary(context, accessFor(context));

    expect(response.status).to.equal(403);
    expect((await response.json()).message).to.equal(
      'LLMO read capability is required to download the Industry Prompt Library',
    );
    expect(s3.getSignedUrl).to.not.have.been.called;
  });

  it('presigns when FACS defers and the member holds llmo/can_view', async () => {
    const authInfo = new AuthInfo().withType('jwt').withAuthenticated(true).withProfile({
      user_id: 'viewer',
      tenants: [{ id: IMS_ORG_ID.split('@')[0] }],
      facs_permissions: ['llmo/can_view'],
    });
    const context = buildContext({ authInfo, facs: { enabled: true } });
    const response = await handleIndustryPromptLibrary(context, accessFor(context));

    expect(response.status).to.equal(200);
    expect(s3.getSignedUrl).to.have.been.calledOnce;
  });

  it('returns 500 when the S3 client is missing, without signing', async () => {
    s3.s3Client = undefined;
    const context = buildContext();
    const response = await handleIndustryPromptLibrary(context, accessFor(context));

    expect(response.status).to.equal(500);
    expect(s3.getSignedUrl).to.not.have.been.called;
  });

  it('returns 500 when the context has no S3 at all', async () => {
    const context = { ...buildContext(), s3: undefined };
    const response = await handleIndustryPromptLibrary(context, accessFor(context));

    expect(response.status).to.equal(500);
    expect(log.error).to.have.been.calledWithMatch('S3 storage is not configured');
  });

  it('returns 500 and logs the error when signing fails', async () => {
    const failure = new Error('signing failed');
    s3.getSignedUrl.rejects(failure);
    const context = buildContext();
    const response = await handleIndustryPromptLibrary(context, accessFor(context));

    expect(response.status).to.equal(500);
    expect((await response.json()).message).to.equal(
      'The Industry Prompt Library is temporarily unavailable',
    );
    expect(log.error).to.have.been.calledWith(
      `Industry Prompt Library: request failed for org ${ORG_ID}`,
      failure,
    );
  });

  it('returns 500 when S3 is not configured, without signing', async () => {
    s3.s3Bucket = undefined;
    const context = buildContext();
    const response = await handleIndustryPromptLibrary(context, accessFor(context));

    expect(response.status).to.equal(500);
    expect(s3.getSignedUrl).to.not.have.been.called;
    expect(log.error).to.have.been.calledWithMatch('S3 storage is not configured');
  });

  it('returns 500 without the error details when an unexpected error occurs', async () => {
    Organization.findById.rejects(new Error('db exploded at arn:aws:secret'));
    const context = buildContext();
    const response = await handleIndustryPromptLibrary(context, accessFor(context));

    expect(response.status).to.equal(500);
    expect((await response.json()).message).to.not.include('arn:aws');
    expect(log.error).to.have.been.calledWith(
      sinon.match.string,
      sinon.match.has('message', 'db exploded at arn:aws:secret'),
    );
  });

  it('rethrows non-product access errors into the generic 500', async () => {
    const context = buildContext();
    const util = accessFor(context);
    sandbox.stub(util, 'hasAccess').rejects(new Error('Missing organization for site'));
    const response = await handleIndustryPromptLibrary(context, util);

    expect(response.status).to.equal(500);
    expect(s3.getSignedUrl).to.not.have.been.called;
  });
});
