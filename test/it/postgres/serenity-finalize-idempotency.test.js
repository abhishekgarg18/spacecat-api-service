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
import { createDataAccess } from '@adobe-aem-sites/spacecat-shared-data-access';
import { createFinalizeOperation } from '../../../src/support/serenity/handlers/prompts-finalize-operation.js';
import { POSTGREST_WRITER_JWT } from '../shared/postgrest-jwt.js';
import { ORG_1_ID } from '../shared/seed-ids.js';
import { resetPostgres } from './seed.js';

describe('Serenity finalize PostgreSQL idempotency', () => {
  let sandbox;
  let firstContext;
  let secondContext;
  let transport;
  let latest;
  let params;
  let log;

  beforeEach(async () => {
    await resetPostgres();
    sandbox = sinon.createSandbox();
    log = {
      debug() {}, info() {}, warn() {}, error() {},
    };
    const connection = {
      postgrestUrl: `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}`,
      postgrestSchema: 'public',
      postgrestApiKey: POSTGREST_WRITER_JWT,
      region: 'us-east-1',
    };
    firstContext = { dataAccess: createDataAccess(connection, log) };
    secondContext = { dataAccess: createDataAccess(connection, log) };
    latest = { status: 'done', started_at: '2026-10-20T10:00:00Z' };
    transport = {
      getPublishStatus: sandbox.stub().callsFake(async () => ({ ...latest })),
      publishProject: sandbox.stub().callsFake(async () => {
        latest = { status: 'running', started_at: '2026-10-20T10:00:01Z' };
      }),
    };
    params = {
      orgId: ORG_1_ID,
      brandId: 'brand-a',
      workspaceId: 'workspace-a',
      callerId: 'caller-a',
      idempotencyKey: 'it-finalize-317',
      slices: [{ geoTargetId: 2840, languageCode: 'en' }],
    };
  });

  afterEach(() => sandbox?.restore());

  const finalize = async (context, request, api, logger) => {
    const operation = await createFinalizeOperation(context, request);
    return operation(api, 'workspace-a', 'project-a', { log: logger });
  };

  it('starts one publish across independent clients, persists evidence, and replays completion', async () => {
    const responses = await Promise.all([
      finalize(firstContext, params, transport, log),
      finalize(secondContext, params, transport, log),
    ]);
    expect(responses.map((result) => result.outcome)).to.deep.equal(['pending', 'pending']);
    expect(transport.publishProject.callCount).to.equal(1);
    expect(transport.publishProject.firstCall.args).to.deep.equal(['workspace-a', 'project-a']);

    latest = { status: 'done', started_at: '2026-10-20T10:00:01Z' };
    expect(await finalize(secondContext, params, transport, log)).to.deep.equal({
      outcome: 'published', publishStatus: 'done',
    });
    const reads = transport.getPublishStatus.callCount;
    expect((await finalize(firstContext, params, transport, log)).outcome).to.equal('published');
    expect(transport.publishProject.callCount).to.equal(1);
    expect(transport.getPublishStatus.callCount).to.equal(reads);

    const { data, error } = await firstContext.dataAccess.services.postgrestClient
      .from('idempotency_keys').select('*')
      .eq('organization_id', ORG_1_ID).eq('endpoint', 'serenity-prompts-finalize');
    expect(error).to.equal(null);
    expect(data).to.have.length(4); // Request, project acceptance, attempt pin, terminal result.
    expect(data.filter((row) => row.response.phase === 'accepted')).to.have.length(1);
    expect(data.find((row) => row.response.phase === 'accepted').response.baselineStartedAt)
      .to.equal('2026-10-20T10:00:00Z');
    expect(data.filter((row) => row.response.startedAt === latest.started_at)).to.have.length(1);
    expect(data.filter((row) => row.response.result?.outcome === 'published')).to.have.length(1);
  });
});
