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

import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { createUiTelemetryHandler } from '../../../src/controllers/llmo/llmo-ui-telemetry.js';
import { UnauthorizedProductError } from '../../../src/support/errors.js';
import { EntitlementDenialError } from '../../../src/support/entitlement-denial-error.js';

use(sinonChai);

describe('llmo-ui-telemetry', () => {
  const sandbox = sinon.createSandbox();

  let getSiteAndValidateAccess;
  let context;

  beforeEach(() => {
    getSiteAndValidateAccess = sandbox.stub().resolves();
    context = {
      params: { siteId: 'site-1' },
      data: {},
      log: {
        info: sandbox.stub(),
        error: sandbox.stub(),
      },
    };
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('returns forbidden when access validation rejects with an entitlement error', async () => {
    getSiteAndValidateAccess.rejects(new EntitlementDenialError('no entitlement'));
    const handler = createUiTelemetryHandler(getSiteAndValidateAccess);

    context.data.events = [{
      event: 'dismiss-click', surface: 'prompt-strategy', pipeline: 'gsc', outcome: 'success',
    }];
    const response = await handler(context);

    expect(response.status).to.equal(403);
    expect(context.log.info).not.to.have.been.called;
  });

  it('returns forbidden when access validation rejects with an unauthorized product error', async () => {
    getSiteAndValidateAccess.rejects(new UnauthorizedProductError('wrong product'));
    const handler = createUiTelemetryHandler(getSiteAndValidateAccess);

    context.data.events = [{
      event: 'dismiss-click', surface: 'prompt-strategy', pipeline: 'gsc', outcome: 'success',
    }];
    const response = await handler(context);

    expect(response.status).to.equal(403);
  });

  it('returns forbidden and logs on an unexpected access validation error', async () => {
    getSiteAndValidateAccess.rejects(new Error('boom'));
    const handler = createUiTelemetryHandler(getSiteAndValidateAccess);

    context.data.events = [{
      event: 'dismiss-click', surface: 'prompt-strategy', pipeline: 'gsc', outcome: 'success',
    }];
    const response = await handler(context);

    expect(response.status).to.equal(403);
    expect(context.log.error).to.have.been.calledWith(sinon.match('UI telemetry access error'));
  });

  it('returns badRequest when events is missing or not an array', async () => {
    const handler = createUiTelemetryHandler(getSiteAndValidateAccess);

    context.data = {};
    expect((await handler(context)).status).to.equal(400);

    context.data = { events: 'not-an-array' };
    expect((await handler(context)).status).to.equal(400);

    context.data = { events: [] };
    expect((await handler(context)).status).to.equal(400);
  });

  it('returns badRequest when the batch exceeds 100 entries', async () => {
    const handler = createUiTelemetryHandler(getSiteAndValidateAccess);
    context.data.events = Array.from({ length: 101 }, () => ({
      event: 'dismiss-click', surface: 'prompt-strategy', pipeline: 'gsc', outcome: 'success',
    }));

    const response = await handler(context);

    expect(response.status).to.equal(400);
  });

  it('logs a valid event with the service=ui-telemetry discriminator and counts it accepted', async () => {
    const handler = createUiTelemetryHandler(getSiteAndValidateAccess);
    context.data.events = [{
      event: 'dismiss-click', surface: 'prompt-strategy', pipeline: 'citation_attempt', outcome: 'success',
    }];

    const response = await handler(context);
    const body = await response.json();

    expect(response.status).to.equal(200);
    expect(body).to.deep.equal({ accepted: 1, rejected: 0 });
    expect(context.log.info).to.have.been.calledWith(sinon.match('service=ui-telemetry'));
    expect(context.log.info).to.have.been.calledWith(sinon.match('pipeline=citation_attempt'));
  });

  it('includes a sanitized error field only when outcome is error', async () => {
    const handler = createUiTelemetryHandler(getSiteAndValidateAccess);
    context.data.events = [{
      event: 'write-back-error',
      surface: 'prompt-library',
      pipeline: 'semrush',
      outcome: 'error',
      error: 'boom\nwith control chars',
    }];

    await handler(context);

    expect(context.log.info).to.have.been.calledWith(sinon.match('error='));
  });

  it('skips a malformed entry without failing the whole batch', async () => {
    const handler = createUiTelemetryHandler(getSiteAndValidateAccess);
    context.data.events = [
      {
        event: 'dismiss-click', surface: 'bogus-surface', pipeline: 'gsc', outcome: 'success',
      },
      {
        event: 'track-click', surface: 'prompt-strategy', pipeline: 'gsc', outcome: 'success',
      },
    ];

    const response = await handler(context);
    const body = await response.json();

    expect(response.status).to.equal(200);
    expect(body).to.deep.equal({ accepted: 1, rejected: 1 });
  });

  it('rejects an entry with an invalid pipeline or outcome value', async () => {
    const handler = createUiTelemetryHandler(getSiteAndValidateAccess);
    context.data.events = [
      {
        event: 'x', surface: 'prompt-strategy', pipeline: 'bogus', outcome: 'success',
      },
      {
        event: 'x', surface: 'prompt-strategy', pipeline: 'gsc', outcome: 'bogus',
      },
      { surface: 'prompt-strategy', pipeline: 'gsc', outcome: 'success' },
      'not-an-object',
    ];

    const response = await handler(context);
    const body = await response.json();

    expect(response.status).to.equal(200);
    expect(body).to.deep.equal({ accepted: 0, rejected: 4 });
  });
});
