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

import { use, expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import { runCreateMarket } from '../../../../src/support/serenity/handlers/create-market-orchestration.js';

use(sinonChai);

const BRAND = '11111111-2222-3333-4444-555555555555';

describe('runCreateMarket — project-created hook (WP 1, LLMO-9084)', () => {
  let sandbox;
  let deps;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    deps = {
      resolveSiteIdentity: sandbox.stub(),
      loadBrand: sandbox.stub().resolves({ getId: () => BRAND }),
      resolveMarketIdentity: sandbox.stub().returns({ domain: 'example.com', primaryUrl: 'example.com' }),
      getBrandAliases: sandbox.stub().resolves([]),
      getBrandUrlSources: sandbox.stub().resolves(null),
      getBrandCompetitors: sandbox.stub().resolves([]),
      isAsyncPromptGenEnabled: sandbox.stub().returns(false),
      resolveDefaultModelIds: sandbox.stub().resolves([]),
      handleCreateMarketSubworkspace: sandbox.stub().resolves({ status: 400, body: {} }),
      brandPointerReloader: sandbox.stub().returns(null),
      resolveCallerId: sandbox.stub().returns('U1'),
      ensureMarketSite: sandbox.stub(),
      linkSiteToRow: sandbox.stub(),
      logMarketCreated: sandbox.stub(),
      maybeEnqueueMarketGeneration: sandbox.stub(),
      resolveBrandName: sandbox.stub(),
      collectAliasNames: sandbox.stub().returns([]),
      maxTopicsOnCreate: 0,
    };
  });

  afterEach(() => sandbox.restore());

  const run = (onProjectCreated, authExtra = {}, extra = {}) => runCreateMarket({
    ctx: {
      data: { market: 'US', languageCode: 'en', brandDomain: 'example.com' },
      params: { spaceCatId: 'org-1' },
      env: {},
      dataAccess: { services: { postgrestClient: {} }, BrandSemrushProject: {}, Brand: {} },
    },
    auth: {
      brandUuid: BRAND, workspaceId: 'ws-1', parentWorkspaceId: 'parent', ...authExtra,
    },
    transport: {},
    writeDeadline: 0,
    log: { warn: sandbox.stub() },
    deps,
    onProjectCreated,
    ...extra,
  });

  it('forwards onProjectCreated to the create handler only when given', async () => {
    const onProjectCreated = sandbox.stub().resolves();
    await run(onProjectCreated);
    expect(deps.handleCreateMarketSubworkspace.firstCall.args[7].onProjectCreated)
      .to.equal(onProjectCreated);

    await run(undefined);
    expect(deps.handleCreateMarketSubworkspace.secondCall.args[7])
      .to.not.have.property('onProjectCreated');
  });

  it('forwards beforeProjectWrite to the create handler only when given', async () => {
    const beforeProjectWrite = sandbox.stub().resolves();
    await run(undefined, {}, { beforeProjectWrite });
    expect(deps.handleCreateMarketSubworkspace.firstCall.args[7].beforeProjectWrite)
      .to.equal(beforeProjectWrite);
    await run(undefined);
    expect(deps.handleCreateMarketSubworkspace.secondCall.args[7])
      .to.not.have.property('beforeProjectWrite');
  });

  it('asks the handler to refuse incomplete project rows only for serenity_v2 (WP 1 P1b)', async () => {
    await run(undefined, { serenityV2: true });
    expect(deps.handleCreateMarketSubworkspace.firstCall.args[7].serenityV2).to.equal(true);
    await run(undefined);
    expect(deps.handleCreateMarketSubworkspace.secondCall.args[7].serenityV2).to.equal(false);
  });

  it('keeps the row strict for every org when the caller requires a complete row (E3)', async () => {
    await run(undefined, {}, { requireCompleteRow: true });
    const [, , , , , workspaceArg, , options] = deps.handleCreateMarketSubworkspace.firstCall.args;
    expect(options.serenityV2).to.equal(true);
    // The workspace model is still the org's (non-v2 here), not forced by the row option.
    expect(workspaceArg).to.equal(null);
  });
});
