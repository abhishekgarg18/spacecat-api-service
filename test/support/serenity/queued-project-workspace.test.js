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
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';
import { ErrorWithStatusCode } from '../../../src/support/utils.js';
import { SerenityTransportError } from '../../../src/support/serenity/serenity-transport-error.js';

use(chaiAsPromised);
use(sinonChai);

const CHILD = '22222222-3333-4444-8555-666666666666';
const ROOT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('queued project workspace', () => {
  let sandbox;
  let context;
  let metadata;
  let query;
  let resolve;
  let validate;
  let ownedProjects;
  let validateQueuedProjectWorkspace;

  before(async () => {
    ({ validateQueuedProjectWorkspace } = await esmock(
      '../../../src/support/serenity/queued-project-workspace.js',
      {
        '../../../src/support/serenity/workspace-resolver.js': {
          resolveBrandWorkspace: (...args) => resolve(...args),
        },
        '../../../src/support/serenity/project-workspace.js': {
          validateProjectWorkspace: (...args) => validate(...args),
          resolveBrandProjectIds: (...args) => ownedProjects(...args),
        },
      },
    ));
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    query = {
      select: sandbox.stub().returnsThis(),
      eq: sandbox.stub().returnsThis(),
      maybeSingle: sandbox.stub().resolves({ data: { organization_id: 'owner-org' } }),
    };
    context = {
      dataAccess: { services: { postgrestClient: { from: sandbox.stub().returns(query) } } },
      log: { warn: sandbox.stub() },
    };
    metadata = {
      brandId: 'brand-id',
      orgId: 'owner-org',
      workspaceId: CHILD,
      serenityV2: false,
      projectId: 'project-id',
      geoTargetId: 2840,
      languageCode: 'en',
    };
    resolve = sandbox.stub().resolves({
      workspaceId: CHILD, parentWorkspaceId: ROOT, serenityV2: false,
    });
    validate = sandbox.stub().resolves();
    ownedProjects = sandbox.stub().resolves(['project-id']);
  });

  afterEach(() => sandbox.restore());

  it('rechecks the actual brand owner and current locale-specific target without cache', async () => {
    expect(await validateQueuedProjectWorkspace(context, metadata)).to.deep.equal({
      workspaceId: CHILD, parentWorkspaceId: ROOT, serenityV2: false,
    });
    expect(context.dataAccess.services.postgrestClient.from)
      .to.have.been.calledOnceWithExactly('brands');
    expect(query.eq).to.have.been.calledOnceWithExactly('id', 'brand-id');
    expect(resolve).to.have.been.calledOnceWithExactly(context, 'owner-org', 'brand-id', {
      bypassCache: true,
      workspaceId: CHILD,
      projectId: 'project-id',
      geoTargetId: 2840,
      languageCode: 'en',
      log: context.log,
    });
  });

  it('checks v2 tree membership and caller reachability with the actual exchanged transport', async () => {
    metadata.serenityV2 = true;
    resolve.resolves({ workspaceId: CHILD, parentWorkspaceId: ROOT, serenityV2: true });
    const transport = {};

    await validateQueuedProjectWorkspace(context, metadata);
    expect(validate).to.not.have.been.called;
    await validateQueuedProjectWorkspace(context, metadata, transport);

    expect(validate).to.have.been.calledOnce;
    expect(validate.firstCall.args[0].getSemrushWorkspaceId()).to.equal(ROOT);
    expect(validate.firstCall.args.slice(1)).to.deep.equal([CHILD, transport]);
  });

  it('replays the persisted CSV locale without replacing the stored target or model', async () => {
    delete metadata.geoTargetId;
    delete metadata.languageCode;
    metadata.mode = 'promptImport';
    metadata.serenityV2 = true;
    metadata.input = { kind: 'csv', geoTargetId: 2840, languageCode: 'en' };
    resolve.callsFake(async (_ctx, _org, _brand, selection) => {
      if (selection.geoTargetId !== 2840 || selection.languageCode !== 'en') {
        throw new ErrorWithStatusCode('The operation has more than one project workspace', 409);
      }
      return { workspaceId: CHILD, parentWorkspaceId: ROOT, serenityV2: true };
    });
    const result = await validateQueuedProjectWorkspace(context, metadata, {});
    expect(result).to.deep.equal({
      workspaceId: CHILD, parentWorkspaceId: ROOT, serenityV2: true,
    });
    expect(validate).to.have.been.calledOnce;
  });

  ['create', 'promptImport'].forEach((mode) => {
    it(`revalidates the saved workspace for a multi-workspace ${mode} manual batch`, async () => {
      delete metadata.projectId;
      delete metadata.geoTargetId;
      delete metadata.languageCode;
      metadata.mode = mode;
      metadata.serenityV2 = true;
      const prompts = [
        { text: 'First prompt', geoTargetId: 2840, languageCode: 'en' },
        { text: 'Second prompt', geoTargetId: 2124, languageCode: 'en' },
      ];
      if (mode === 'create') {
        metadata.prompts = prompts;
      } else {
        metadata.input = { kind: 'manual', prompts };
      }
      resolve.callsFake(async (_ctx, _org, _brand, selection) => {
        if (selection.workspaceId !== CHILD) {
          throw new ErrorWithStatusCode('The operation has more than one project workspace', 409);
        }
        return { workspaceId: CHILD, parentWorkspaceId: ROOT, serenityV2: true };
      });

      expect(await validateQueuedProjectWorkspace(context, metadata, {})).to.deep.equal({
        workspaceId: CHILD, parentWorkspaceId: ROOT, serenityV2: true,
      });
      expect(validate).to.have.been.calledOnce;
      expect(metadata.workspaceId).to.equal(CHILD);
      expect(metadata.serenityV2).to.equal(true);
    });
  });

  it('propagates unreachable v2 workspace refusal', async () => {
    metadata.serenityV2 = true;
    resolve.resolves({ workspaceId: CHILD, parentWorkspaceId: ROOT, serenityV2: true });
    validate.rejects(new Error('unreachable workspace'));
    await expect(validateQueuedProjectWorkspace(context, metadata, {}))
      .to.be.rejectedWith('unreachable workspace');
  });

  ['items', 'retryItems'].forEach((field) => {
    it(`rejects a revoked project in reclassification ${field} before upstream proof`, async () => {
      metadata.mode = 'reclassify';
      metadata.serenityV2 = true;
      delete metadata.projectId;
      metadata[field] = [{ projectId: 'revoked-project', promptId: 'prompt-id', text: 'Question' }];
      resolve.resolves({ workspaceId: CHILD, parentWorkspaceId: ROOT, serenityV2: true });

      await expect(validateQueuedProjectWorkspace(context, metadata, {}))
        .to.be.rejectedWith(ErrorWithStatusCode)
        .and.eventually.have.property('status', 409);

      expect(validate).not.to.have.been.called;
    });
  });

  it('accepts owned projects across both active and retry reclassification items', async () => {
    metadata.mode = 'reclassify';
    metadata.serenityV2 = true;
    delete metadata.projectId;
    metadata.items = [{ projectId: 'project-id', promptId: 'prompt-1', text: 'First question' }];
    metadata.retryItems = [{ projectId: 'other-owned', promptId: 'prompt-2', text: 'Second question' }];
    ownedProjects.resolves(['project-id', 'other-owned']);
    resolve.resolves({ workspaceId: CHILD, parentWorkspaceId: ROOT, serenityV2: true });

    await validateQueuedProjectWorkspace(context, metadata, {});

    expect(ownedProjects).to.have.been.calledOnceWithExactly(context, 'brand-id', CHILD);
    expect(validate).to.have.been.calledOnce;
  });

  it('preserves a dependency failure while reading the live embedded-project allowlist', async () => {
    metadata.mode = 'reclassify';
    metadata.serenityV2 = true;
    metadata.items = [{ projectId: 'project-id', promptId: 'prompt-id', text: 'Question' }];
    resolve.resolves({ workspaceId: CHILD, parentWorkspaceId: ROOT, serenityV2: true });
    ownedProjects.rejects(new ErrorWithStatusCode('Project workspace storage is unavailable', 503));

    await expect(validateQueuedProjectWorkspace(context, metadata, {}))
      .to.be.rejectedWith(ErrorWithStatusCode)
      .and.eventually.have.property('status', 503);
    expect(validate).not.to.have.been.called;
  });

  [
    ['model throttling', Object.assign(new Error('throttled'), { $metadata: { httpStatusCode: 429 } })],
    ['model service failure', Object.assign(new Error('unavailable'), { $metadata: { httpStatusCode: 503 } })],
    ['model connection failure', Object.assign(new Error('disconnected'), { code: 'ECONNRESET' })],
  ].forEach(([name, failure]) => {
    it(`normalizes a transient workspace-resolution ${name} to the queued retry contract`, async () => {
      resolve.rejects(failure);
      const error = await validateQueuedProjectWorkspace(context, metadata, {}).catch((e) => e);
      expect(error).to.be.instanceOf(ErrorWithStatusCode);
      expect(error.status).to.equal(503);
      expect(validate).not.to.have.been.called;
    });
  });

  [
    ['admission refusal', new ErrorWithStatusCode('Workspace changed', 409)],
    ['programming failure', new TypeError('Invalid resolver state')],
  ].forEach(([name, failure]) => {
    it(`preserves a workspace-resolution ${name} instead of retrying it`, async () => {
      resolve.rejects(failure);
      const error = await validateQueuedProjectWorkspace(context, metadata, {}).catch((e) => e);
      expect(error).to.equal(failure);
    });
  });

  [
    ['HTTP 500', new SerenityTransportError(500, 'unavailable')],
    ['HTTP 503', new SerenityTransportError(503, 'unavailable')],
    ['request timeout', new SerenityTransportError(504, 'timeout')],
    ['network failure', new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })],
  ].forEach(([name, failure]) => {
    it(`normalizes a role-proof ${name} to the queued retry contract`, async () => {
      metadata.serenityV2 = true;
      resolve.resolves({ workspaceId: CHILD, parentWorkspaceId: ROOT, serenityV2: true });
      validate.rejects(failure);
      const error = await validateQueuedProjectWorkspace(context, metadata, {}).catch((e) => e);
      expect(error).to.be.instanceOf(ErrorWithStatusCode);
      expect(error.status).to.equal(503);
    });
  });

  it('does not normalize an authoritative role denial into a retry', async () => {
    metadata.serenityV2 = true;
    resolve.resolves({ workspaceId: CHILD, parentWorkspaceId: ROOT, serenityV2: true });
    const failure = new SerenityTransportError(403, 'denied');
    validate.rejects(failure);
    const error = await validateQueuedProjectWorkspace(context, metadata, {}).catch((e) => e);
    expect(error).to.equal(failure);
  });

  [
    ['missing snapshot', { serenityV2: undefined }],
    ['missing target', { workspaceId: undefined }],
    ['conflicting targets', { semrushWorkspaceId: ROOT }],
  ].forEach(([name, fields]) => {
    it(`rejects ${name} without querying ownership or dispatching`, async () => {
      await expect(validateQueuedProjectWorkspace(context, { ...metadata, ...fields }))
        .to.be.rejectedWith('missing or inconsistent');
      expect(context.dataAccess.services.postgrestClient.from).to.not.have.been.called;
      expect(resolve).to.not.have.been.called;
    });
  });

  [
    ['root target', { workspaceId: ROOT }],
    ['missing root', { parentWorkspaceId: null }],
    ['changed model', { serenityV2: true }],
    ['changed target', { workspaceId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff' }],
  ].forEach(([name, fields]) => {
    it(`rejects a ${name} instead of retargeting the queued job`, async () => {
      if (name === 'root target') {
        metadata.workspaceId = ROOT;
      }
      resolve.resolves({
        workspaceId: CHILD, parentWorkspaceId: ROOT, serenityV2: false, ...fields,
      });
      await expect(validateQueuedProjectWorkspace(context, metadata))
        .to.be.rejectedWith('no longer valid');
      expect(validate).to.not.have.been.called;
    });
  });

  it('rejects cross-organization brand metadata before workspace resolution', async () => {
    query.maybeSingle.resolves({ data: { organization_id: 'different-org' } });
    await expect(validateQueuedProjectWorkspace(context, metadata))
      .to.be.rejectedWith('does not match its brand');
    expect(resolve).to.not.have.been.called;
  });

  it('fails closed when brand ownership cannot be read', async () => {
    query.maybeSingle.resolves({ error: { message: 'unavailable' } });
    await expect(validateQueuedProjectWorkspace(context, metadata))
      .to.be.rejectedWith('ownership is unavailable');
    expect(resolve).to.not.have.been.called;
  });
});
