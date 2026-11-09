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

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect } from 'chai';
import sinon from 'sinon';
import { createDataAccess } from '@adobe-aem-sites/spacecat-shared-data-access';
import { ImsPromiseClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import {
  ORG_1_ID, ORG_3_ID, SERENITY_ORG_PARENT_WS_ID, SERENITY_MOCK_WORKSPACE_ID,
} from '../seed-ids.js';
import { createAdminToken, createFacsSubjectToken, createReadOnlyAdminToken } from '../auth.js';
import { createHttpClient } from '../http-client.js';
import { SQS } from '../../../../src/support/sqs.js';
import { createWorkspaceHandler } from '../../../../src/support/serenity/handlers/create-workspace-job.js';
import {
  dispatchWorkspaceCreation, failWorkspaceOperationBeforeDispatch, reserveWorkspaceCreation,
} from '../../../../src/support/serenity/workspace-management.js';

const httpUtilsRequire = createRequire(import.meta.resolve('@adobe-aem-sites/spacecat-shared-http-utils'));
const { LaunchDarklyClient } = await import(
  httpUtilsRequire.resolve('@adobe-aem-sites/spacecat-shared-launchdarkly-client')
);

export default function workspaceManagementTests(getContext, resetData) {
  describe('Workspace management HTTP and PostgreSQL boundaries', () => {
    const base = `/v2/orgs/${ORG_1_ID}/serenity/workspaces`;
    const headers = { 'x-promise-token': 'it-browser-promise' };
    const origin = 'https://workspace-vendor.example.test';
    let sandbox;
    let environment;
    let originalFetch;
    let context;
    let client;
    let operationId;
    let createdId;
    let family;
    let roles;
    let calls;
    let send;
    let worker;
    let createDelay;
    let createStarted;
    let notifyCreateStarted;

    before(() => resetData());

    beforeEach(async () => {
      sandbox = sinon.createSandbox();
      originalFetch = globalThis.fetch;
      const overrides = {
        FACS_EXCEPTION_INTERNAL_ORGS: '',
        SERENITY_ALLOW_NON_IMS_AUTH: 'false',
        SEMRUSH_USERS_BASE_URL: origin,
        IMS_PROMISE_CONSUMER_CLIENT_ID: 'it-workspace-consumer',
        IMS_PROMISE_CONSUMER_CLIENT_SECRET: 'it-workspace-secret',
      };
      environment = Object.fromEntries(Object.keys(overrides)
        .map((key) => [key, process.env[key]]));
      Object.assign(process.env, overrides);
      sandbox.stub(LaunchDarklyClient, 'createFrom').returns({
        init: async () => {},
        isFlagEnabledForIMSOrg: async () => true,
      });
      sandbox.stub(ImsPromiseClient, 'createFrom').returns({
        exchangeToken: sandbox.stub().resolves({ access_token: 'it-workspace-ims' }),
        getPromiseToken: sandbox.stub().resolves({
          promise_token: 'it-worker-only-promise', expires_in: 3600, token_type: 'bearer',
        }),
      });
      send = sandbox.stub(SQS.prototype, 'sendMessage').resolves();
      operationId = randomUUID();
      createdId = randomUUID();
      worker = undefined;
      createDelay = 0;
      createStarted = new Promise((resolve) => {
        notifyCreateStarted = resolve;
      });
      family = [
        { id: SERENITY_ORG_PARENT_WS_ID, title: 'Root' },
        { id: SERENITY_MOCK_WORKSPACE_ID, parent_id: SERENITY_ORG_PARENT_WS_ID, title: 'Child' },
      ];
      roles = new Map([
        [SERENITY_ORG_PARENT_WS_ID, 'role/workspace/admin'],
        [SERENITY_MOCK_WORKSPACE_ID, 'role/workspace/admin'],
      ]);
      calls = [];
      // Only vendor transport is synthetic; HTTP, authentication, FACS and SQL stay real.
      globalThis.fetch = async (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        const url = new URL(request.url);
        if (url.origin !== origin) {
          return originalFetch(input, init);
        }
        expect(request.headers.get('authorization')).to.equal('Bearer it-workspace-ims');
        calls.push({ method: request.method, path: url.pathname });
        let body;
        if (request.method === 'POST') {
          expect(url.pathname).to.equal(`/enterprise/users/api/v2/workspaces/${SERENITY_ORG_PARENT_WS_ID}/child`);
          notifyCreateStarted();
          await sleep(createDelay, undefined, { signal: init.signal });
          const submitted = await request.json();
          family.push({
            id: createdId, parent_id: SERENITY_ORG_PARENT_WS_ID, title: submitted.title,
          });
          body = { id: createdId };
        } else if (request.method === 'PUT') {
          const submitted = await request.json();
          const selected = family.find((item) => item.id === url.pathname.split('/').at(-1));
          selected.title = submitted.title;
          body = {};
        } else if (url.pathname.endsWith('/role')) {
          body = { role: roles.get(url.pathname.split('/').at(-2)) };
        } else if (url.pathname.endsWith('/status')) {
          body = { status: 'created' };
        } else {
          expect(url.pathname).to.equal(`/enterprise/users/api/v1/workspaces/${SERENITY_ORG_PARENT_WS_ID}/family`);
          body = family;
        }
        return new Response(JSON.stringify(body), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      };
      const log = {
        debug() {}, info() {}, warn() {}, error() {},
      };
      const dataAccess = createDataAccess({
        postgrestUrl: process.env.POSTGREST_URL,
        postgrestSchema: process.env.POSTGREST_SCHEMA,
        postgrestApiKey: process.env.POSTGREST_API_KEY,
      }, log);
      context = { dataAccess, env: process.env, log };
      const pg = dataAccess.services.postgrestClient;
      const removed = await pg.from('feature_flags').delete()
        .eq('organization_id', ORG_1_ID).eq('product', 'LLMO')
        .eq('flag_name', 'serenity_v2');
      expect(removed.error).to.equal(null);
      const inserted = await pg.from('feature_flags').insert({
        organization_id: ORG_1_ID, product: 'LLMO', flag_name: 'serenity_v2', flag_value: true,
      });
      expect(inserted.error).to.equal(null);
      const { baseUrl, tokens } = getContext();
      client = createHttpClient(baseUrl, {
        ...tokens,
        user: await createFacsSubjectToken({
          sub: 'workspace-member@example.com',
          trialEmail: 'workspace-member@example.com',
          facsPermissions: ['llmo/can_view'],
        }),
      }).user;
    });

    afterEach(async () => {
      await worker?.catch(() => {});
      globalThis.fetch = originalFetch;
      sandbox.restore();
      Object.entries(environment).forEach(([key, value]) => {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      });
    });

    after(() => resetData());

    const submit = () => client.post(base, { operationId, title: 'New workspace' }, headers);
    const monitor = () => client.get(`${base}/operations/${operationId}`, headers);
    const receipt = () => context.dataAccess.AsyncJob.findById(operationId);
    const rawReceipt = async () => {
      const { data, error } = await context.dataAccess.services.postgrestClient
        .from('async_jobs').select('result,status,expires_at').eq('id', operationId).single();
      expect(error).to.equal(null);
      return data;
    };
    const reserve = () => reserveWorkspaceCreation(context, {
      organizationId: ORG_1_ID, operationId, title: 'New workspace',
    });
    const runWorker = async () => {
      const stored = await receipt();
      const job = await context.dataAccess.AsyncJob.findById(stored.getMetadata().workerJobId);
      return createWorkspaceHandler(context, job, 'it-workspace-ims');
    };

    it('serves an unauthenticated browser preflight without vendor calls', async () => {
      const previewOrigin = 'https://preview.example.test';
      const requestedHeaders = [
        'authorization', 'content-type', 'x-client-type', 'x-promise-token', 'x-promise-audience',
      ];
      const response = await originalFetch(`${getContext().baseUrl}${base}`, {
        method: 'OPTIONS',
        headers: {
          origin: previewOrigin,
          'access-control-request-method': 'GET',
          'access-control-request-headers': requestedHeaders.join(', '),
        },
      });
      expect(response.status).to.equal(204);
      expect(response.headers.get('access-control-allow-origin')).to.be.oneOf(['*', previewOrigin]);
      const allowedMethods = (response.headers.get('access-control-allow-methods') || '')
        .split(',').map((method) => method.trim().toLowerCase());
      expect(allowedMethods).to.include('get');
      const allowedHeaders = (response.headers.get('access-control-allow-headers') || '')
        .split(',').map((header) => header.trim().toLowerCase());
      expect(allowedHeaders).to.include.members(requestedHeaders);
      expect(await response.text()).to.equal('');
      expect(response.headers.get('cache-control')).to.equal('private, no-store');
      expect(calls).to.deep.equal([]);
      expect(send).not.to.have.been.called;
    });

    it('admits members without Manager and scopes edit authority to the selected workspace', async () => {
      roles.set(SERENITY_ORG_PARENT_WS_ID, 'role/workspace/viewer');
      const listed = await client.get(base, headers);
      expect(listed.status, JSON.stringify(listed.body)).to.equal(200);
      expect(listed.body.permissions.canEdit).to.equal(false);
      expect(listed.body.workspaces[0].permissions.canEdit).to.equal(true);
      const renamed = await client.patch(`${base}/${SERENITY_MOCK_WORKSPACE_ID}`, { title: 'Renamed' }, headers);
      expect(renamed.status, JSON.stringify(renamed.body)).to.equal(200);
      expect(family[1].title).to.equal('Renamed');
      const denied = await submit();
      expect(denied.status, JSON.stringify(denied.body)).to.equal(403);
      expect(denied.body.error.code).to.equal('WORKSPACE_EDIT_FORBIDDEN');
      expect(await receipt()).not.to.exist;
      roles.set(SERENITY_MOCK_WORKSPACE_ID, 'role/workspace/viewer');
      const { baseUrl, tokens } = getContext();
      const claimed = createHttpClient(baseUrl, {
        ...tokens,
        user: await createFacsSubjectToken({
          sub: 'workspace-member@example.com',
          trialEmail: 'workspace-member@example.com',
          facsPermissions: ['llmo/can_edit_workspace', 'llmo/can_manage_users'],
        }),
      }).user;
      const claimedEdit = await claimed.patch(`${base}/${SERENITY_MOCK_WORKSPACE_ID}`, { title: 'Denied' }, headers);
      expect(claimedEdit.status).to.equal(403);
      expect(claimedEdit.body.error.code).to.equal('WORKSPACE_EDIT_FORBIDDEN');
      expect(family[1].title).to.equal('Renamed');
      const callsBeforeForeign = calls.length;
      const foreign = await client.get(`/v2/orgs/${ORG_3_ID}/serenity/workspaces`, headers);
      expect(foreign.status).to.equal(403);
      expect(calls).to.have.lengthOf(callsBeforeForeign);
      expect(send).not.to.have.been.called;
      expect(calls.filter((call) => call.method === 'POST')).to.have.lengthOf(0);
    });

    it('admits different-tenant personal internal admins without substituting vendor authority or rollout', async () => {
      const { baseUrl, tokens } = getContext();
      client = createHttpClient(baseUrl, {
        ...tokens,
        user: await createAdminToken({
          isS2SAdmin: false, imsOrgIdent: 'INTERNAL@AdobeOrg', trialEmail: 'test-admin@adobe.com',
        }),
      }).user;
      const listed = await client.get(base, headers);
      expect(listed.status, JSON.stringify(listed.body)).to.equal(200);
      expect(listed.body.permissions.canEdit).to.equal(true);
      expect((await submit()).status).to.equal(202);
      expect((await monitor()).status).to.equal(200);
      const renamed = await client.patch(`${base}/${SERENITY_MOCK_WORKSPACE_ID}`, { title: 'Admin rename' }, headers);
      expect(renamed.status, JSON.stringify(renamed.body)).to.equal(200);
      expect(family[1].title).to.equal('Admin rename');
      const writes = calls.filter((call) => call.method !== 'GET').length;
      roles.set(SERENITY_ORG_PARENT_WS_ID, 'role/workspace/viewer');
      roles.set(SERENITY_MOCK_WORKSPACE_ID, 'role/workspace/viewer');
      expect((await submit()).status).to.equal(403);
      expect((await client.patch(`${base}/${SERENITY_MOCK_WORKSPACE_ID}`, { title: 'Denied' }, headers)).status).to.equal(403);
      expect(calls.filter((call) => call.method !== 'GET')).to.have.lengthOf(writes);
      expect(family[1].title).to.equal('Admin rename');
      expect(send).to.have.been.calledOnce;
      const s2s = createHttpClient(baseUrl, tokens).admin;
      expect((await s2s.get(base, headers)).status).to.equal(403);
      const disabled = await context.dataAccess.services.postgrestClient.from('feature_flags')
        .update({ flag_value: false }).eq('organization_id', ORG_1_ID)
        .eq('product', 'LLMO')
        .eq('flag_name', 'serenity_v2');
      expect(disabled.error).to.equal(null);
      expect((await client.get(base, headers)).status).to.equal(403);
    });

    it('allows different-tenant read-only admin HTTP reads without workspace mutations', async () => {
      const { baseUrl, tokens } = getContext();
      client = createHttpClient(baseUrl, {
        ...tokens,
        user: await createReadOnlyAdminToken({
          imsOrgIdent: 'INTERNAL@AdobeOrg', trialEmail: 'test-readonly-admin@adobe.com',
        }),
      }).user;
      const listed = await client.get(base, headers);
      expect(listed.status, JSON.stringify(listed.body)).to.equal(200);
      expect(listed.body.permissions.canEdit).to.equal(false);
      expect(listed.body.workspaces[0].permissions.canEdit).to.equal(false);
      expect((await submit()).status).to.equal(403);
      expect((await client.patch(`${base}/${SERENITY_MOCK_WORKSPACE_ID}`, { title: 'Denied' }, headers)).status).to.equal(403);
      expect(await receipt()).not.to.exist;
      expect(send).not.to.have.been.called;
      expect(calls.every((call) => call.method === 'GET' && call.path.endsWith('/family'))).to.equal(true);
      await reserve();
      const pending = await monitor();
      expect(pending.status, JSON.stringify(pending.body)).to.equal(200);
      expect(pending.body.state).to.equal('pending');
      expect(pending.body.workspace).to.equal(null);
      expect(calls.every((call) => call.method === 'GET')).to.equal(true);
      expect(send).not.to.have.been.called;
    });

    it('returns 202 while creation exceeds 15s, dispatches once and survives worker deletion', async () => {
      createDelay = 16_000;
      send.callsFake(async () => {
        worker = runWorker();
        worker.catch(() => {});
        await createStarted;
      });
      const started = performance.now();
      const accepted = await submit();
      expect(accepted.status, JSON.stringify(accepted.body)).to.equal(202);
      expect(performance.now() - started).to.be.lessThan(15_000);
      const replay = await submit();
      expect(replay.status).to.equal(202);
      await Promise.all([worker, runWorker()]);
      expect(send).to.have.been.calledOnce;
      expect(calls.filter((call) => call.method === 'POST')).to.have.lengthOf(1);
      const stored = await receipt();
      expect((await rawReceipt()).expires_at).to.equal(null);
      expect(stored.getResult().workspaceId).to.equal(createdId);
      expect(JSON.stringify(stored.getMetadata())).not.to.include('New workspace');
      const deleted = await context.dataAccess.services.postgrestClient.from('async_jobs')
        .delete().eq('id', stored.getMetadata().workerJobId);
      expect(deleted.error).to.equal(null);
      const ready = await monitor();
      expect(ready.status, JSON.stringify(ready.body)).to.equal(200);
      expect(ready.body.state).to.equal('ready');
      expect(ready.body.workspace.id).to.equal(createdId);
    });

    it('rechecks revoked administration before the irreversible worker dispatch', async () => {
      expect((await submit()).status).to.equal(202);
      roles.set(SERENITY_ORG_PARENT_WS_ID, 'role/workspace/viewer');
      await expect(runWorker()).to.be.rejectedWith('Workspace administrator required');
      expect((await rawReceipt()).result).to.equal(null);
      expect(calls.filter((call) => call.method === 'POST')).to.have.lengthOf(0);
    });

    it('never dispatches after a committed SQL marker loses its acknowledgement', async () => {
      const accepted = await submit();
      expect(accepted.status, JSON.stringify(accepted.body)).to.equal(202);
      const pg = context.dataAccess.services.postgrestClient;
      const from = pg.from.bind(pg);
      sandbox.stub(pg, 'from').callsFake((table) => {
        const query = from(table);
        if (table === 'async_jobs') {
          const update = query.update.bind(query);
          query.update = (values) => {
            const pending = update(values);
            const select = pending.select.bind(pending);
            pending.select = async (columns) => {
              const result = await select(columns);
              expect(result.error).to.equal(null);
              throw new Error('Lost SQL acknowledgement');
            };
            return pending;
          };
        }
        return query;
      });
      await expect(runWorker()).to.be.rejectedWith('Lost SQL acknowledgement');
      await runWorker();
      expect((await receipt()).getResult().nonce).to.be.a('string');
      expect((await monitor()).body.state).to.equal('unknown');
      expect(calls.filter((call) => call.method === 'POST')).to.have.lengthOf(0);
    });

    it('never recovers enqueue ownership from a lost receipt insert acknowledgement', async () => {
      const jobs = context.dataAccess.AsyncJob;
      const create = jobs.create.bind(jobs);
      sandbox.stub(jobs, 'create').callsFake(async (values) => {
        await create(values);
        throw new Error('Lost receipt acknowledgement');
      });
      expect((await reserve()).owner).to.equal(false);
      const stored = await receipt();
      expect((await rawReceipt()).result).to.equal(null);
      expect(await jobs.findById(stored.getMetadata().workerJobId)).not.to.exist;
      expect(send).not.to.have.been.called;
    });

    it('makes dispatch and pre-dispatch failure mutually exclusive in PostgreSQL', async () => {
      const { receipt: stored } = await reserve();
      await Promise.all([
        dispatchWorkspaceCreation(context, stored, SERENITY_ORG_PARENT_WS_ID),
        failWorkspaceOperationBeforeDispatch(context, stored),
      ]);
      const final = await rawReceipt();
      const failed = final.status === 'FAILED' && final.result === null;
      const dispatched = final.status === 'IN_PROGRESS'
        && typeof final.result?.nonce === 'string';
      expect(failed !== dispatched).to.equal(true);
    });
  });
}
