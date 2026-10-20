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
import { createDataAccess, Suggestion } from '@adobe-aem-sites/spacecat-shared-data-access';
import { FixesController } from '../../../src/controllers/fixes.js';
import { POSTGREST_WRITER_JWT } from '../shared/postgrest-jwt.js';
import {
  FIX_5_ID,
  OPPTY_6_ID,
  SITE_2_ID,
  SUGG_9_ID,
} from '../shared/seed-ids.js';
import { resetPostgres } from './seed.js';

const POSTGREST_URL = `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}`;
const AUTOFIX_JOBS_QUEUE = 'it-autofix-jobs-queue';
const CALLER_ID = 'fix-revert-it@example.com';

function createIntegrationDataAccess() {
  return createDataAccess({
    postgrestUrl: POSTGREST_URL,
    postgrestSchema: 'public',
    postgrestApiKey: POSTGREST_WRITER_JWT,
    region: 'us-east-1',
  }, {
    debug() {},
    info() {},
    warn() {},
    error() {},
  });
}

function createContext(dataAccess, sendMessage) {
  return {
    dataAccess,
    sqs: { sendMessage },
    env: { AUTOFIX_JOBS_QUEUE },
    log: {
      debug() {},
      info() {},
      warn() {},
      error() {},
    },
  };
}

function createAsoAccessControl() {
  return {
    hasS2SCapability: sinon.stub().resolves({ allowed: false, reason: 'not-s2s' }),
    hasAccess: sinon.stub().resolves(true),
    hasLlmoCapabilityForSite: sinon.stub().resolves(false),
    llmoForbiddenMessage: sinon.stub().callsFake((message) => message),
  };
}

function createRequestContext(extraHeaders = {}) {
  return {
    params: {
      siteId: SITE_2_ID,
      opportunityId: OPPTY_6_ID,
    },
    data: {
      fixIds: [FIX_5_ID],
    },
    pathInfo: {
      headers: {
        'x-product': 'ASO',
        ...extraHeaders,
      },
    },
    attributes: {
      authInfo: {
        getProfile: () => ({ email: CALLER_ID }),
      },
    },
    log: {
      error() {},
    },
  };
}

async function resetDispatcherSuggestion(dataAccess) {
  const suggestion = await dataAccess.Suggestion.findById(SUGG_9_ID);
  if (suggestion && suggestion.getStatus() !== Suggestion.STATUSES.FIXED) {
    suggestion.setStatus(Suggestion.STATUSES.FIXED);
    await suggestion.save();
  }
}

describe('Fix revert PostgreSQL success path', () => {
  let dataAccess;

  beforeEach(async () => {
    await resetPostgres();
    dataAccess = createIntegrationDataAccess();
  });

  afterEach(async () => {
    if (dataAccess) {
      await resetDispatcherSuggestion(dataAccess);
    }
  });

  it('queues a dispatcher revert and persists linked suggestions as IN_PROGRESS', async () => {
    const sendMessage = sinon.stub().resolves();
    const controller = new FixesController(
      createContext(dataAccess, sendMessage),
      createAsoAccessControl(),
    );

    const response = await controller.revertFixes(createRequestContext());

    expect(response.status).to.equal(207);
    const body = await response.json();
    expect(body.metadata).to.deep.equal({ total: 1, success: 1, failed: 0 });
    expect(body.fixes).to.have.lengthOf(1);
    expect(body.fixes[0]).to.include({
      uuid: FIX_5_ID,
      index: 0,
      statusCode: 202,
    });
    expect(body.fixes[0].fix).to.include({
      id: FIX_5_ID,
      opportunityId: OPPTY_6_ID,
      status: 'DEPLOYED',
    });

    expect(sendMessage).to.have.been.calledOnceWithExactly(AUTOFIX_JOBS_QUEUE, {
      siteId: SITE_2_ID,
      opportunityId: OPPTY_6_ID,
      action: 'revert',
      fixIds: [FIX_5_ID],
      suggestionIds: [SUGG_9_ID],
      triggeredBy: CALLER_ID,
    });

    const suggestion = await dataAccess.Suggestion.findById(SUGG_9_ID);
    expect(suggestion.getStatus()).to.equal(Suggestion.STATUSES.IN_PROGRESS);
  });

  it('forwards x-promise-token into the queued revert message', async () => {
    const sendMessage = sinon.stub().resolves();
    const controller = new FixesController(
      createContext(dataAccess, sendMessage),
      createAsoAccessControl(),
    );

    const response = await controller.revertFixes(
      createRequestContext({ 'x-promise-token': 'it-promise-token' }),
    );

    expect(response.status).to.equal(207);
    const body = await response.json();
    expect(body.metadata).to.deep.equal({ total: 1, success: 1, failed: 0 });

    expect(sendMessage).to.have.been.calledOnceWithExactly(AUTOFIX_JOBS_QUEUE, {
      siteId: SITE_2_ID,
      opportunityId: OPPTY_6_ID,
      action: 'revert',
      fixIds: [FIX_5_ID],
      suggestionIds: [SUGG_9_ID],
      triggeredBy: CALLER_ID,
      promiseToken: { promise_token: 'it-promise-token' },
    });

    const suggestion = await dataAccess.Suggestion.findById(SUGG_9_ID);
    expect(suggestion.getStatus()).to.equal(Suggestion.STATUSES.IN_PROGRESS);
  });
});
