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
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';

import {
  resolveWorkspaceId,
  resolveBrandWorkspace,
  clearWorkspaceCache,
  clearBrandWorkspaceCache,
  CACHE_TTL_MS,
  BRAND_CACHE_TTL_MS,
  NEG_TTL_MS,
  MAX_ENTRIES,
} from '../../../src/support/serenity/workspace-resolver.js';

use(chaiAsPromised);
use(sinonChai);

const SPACECAT_ORG = 'org-aaa-111';
const WORKSPACE = 'workspace-xyz';

function makeCtx(findByIdStub) {
  return {
    dataAccess: {
      Organization: {
        findById: findByIdStub,
      },
    },
  };
}

function makeOrg(workspaceId) {
  return {
    getSemrushWorkspaceId: () => workspaceId,
  };
}

describe('resolveWorkspaceId', () => {
  const sandbox = sinon.createSandbox();
  let clock;

  beforeEach(() => {
    clearWorkspaceCache();
  });

  afterEach(() => {
    if (clock) {
      clock.restore();
      clock = undefined;
    }
    sandbox.restore();
  });

  it('returns null when spaceCatId is missing or blank', async () => {
    const ctx = makeCtx(sandbox.stub());
    expect(await resolveWorkspaceId(ctx, '')).to.equal(null);
    expect(await resolveWorkspaceId(ctx, undefined)).to.equal(null);
    expect(await resolveWorkspaceId(ctx, null)).to.equal(null);
    expect(ctx.dataAccess.Organization.findById).to.not.have.been.called;
  });

  it('returns the workspace id for an onboarded org', async () => {
    const findById = sandbox.stub().resolves(makeOrg(WORKSPACE));
    const result = await resolveWorkspaceId(makeCtx(findById), SPACECAT_ORG);
    expect(result).to.equal(WORKSPACE);
    expect(findById).to.have.been.calledOnceWithExactly(SPACECAT_ORG);
  });

  it('returns null when the org has no semrush_workspace_id', async () => {
    const findById = sandbox.stub().resolves(makeOrg(null));
    const result = await resolveWorkspaceId(makeCtx(findById), SPACECAT_ORG);
    expect(result).to.equal(null);
  });

  it('returns null when the org is not found at all', async () => {
    const findById = sandbox.stub().resolves(null);
    const result = await resolveWorkspaceId(makeCtx(findById), SPACECAT_ORG);
    expect(result).to.equal(null);
  });

  it('caches the resolved workspace id within the TTL', async () => {
    const findById = sandbox.stub().resolves(makeOrg(WORKSPACE));
    const ctx = makeCtx(findById);

    await resolveWorkspaceId(ctx, SPACECAT_ORG);
    await resolveWorkspaceId(ctx, SPACECAT_ORG);
    await resolveWorkspaceId(ctx, SPACECAT_ORG);

    expect(findById).to.have.been.calledOnce;
  });

  it('caches a null workspace briefly (negative TTL) — does not re-hit immediately', async () => {
    const findById = sandbox.stub().resolves(null);
    const ctx = makeCtx(findById);

    await resolveWorkspaceId(ctx, SPACECAT_ORG);
    await resolveWorkspaceId(ctx, SPACECAT_ORG);

    expect(findById).to.have.been.calledOnce;
  });

  it('expires negative entries after NEG_TTL_MS — newly-onboarded orgs unblock fast', async () => {
    clock = sandbox.useFakeTimers({ now: 1_700_000_000_000, shouldAdvanceTime: false });
    const findById = sandbox.stub();
    findById.onFirstCall().resolves(null);
    findById.onSecondCall().resolves(makeOrg(WORKSPACE));
    const ctx = makeCtx(findById);

    expect(await resolveWorkspaceId(ctx, SPACECAT_ORG)).to.equal(null);

    clock.tick(NEG_TTL_MS + 1);
    expect(await resolveWorkspaceId(ctx, SPACECAT_ORG)).to.equal(WORKSPACE);
    expect(findById).to.have.been.calledTwice;
  });

  it('evicts the oldest entry once the cache exceeds MAX_ENTRIES', async () => {
    const findById = sandbox.stub().callsFake((id) => Promise.resolve(makeOrg(`ws-${id}`)));
    const ctx = makeCtx(findById);

    // Fill the cache slightly over the cap.
    for (let i = 0; i < MAX_ENTRIES + 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await resolveWorkspaceId(ctx, `org-${i}`);
    }
    // The earliest entries should have been evicted; re-querying them
    // re-hits the data layer.
    findById.resetHistory();
    await resolveWorkspaceId(ctx, 'org-0');
    expect(findById).to.have.been.calledOnce;
  });

  it('expires the cache after CACHE_TTL_MS', async () => {
    clock = sandbox.useFakeTimers({ now: 1_700_000_000_000, shouldAdvanceTime: false });
    const findById = sandbox.stub().resolves(makeOrg(WORKSPACE));
    const ctx = makeCtx(findById);

    await resolveWorkspaceId(ctx, SPACECAT_ORG);
    expect(findById).to.have.been.calledOnce;

    // Just inside the TTL: still cached.
    clock.tick(CACHE_TTL_MS - 1);
    await resolveWorkspaceId(ctx, SPACECAT_ORG);
    expect(findById).to.have.been.calledOnce;

    // Just past the TTL: re-fetch.
    clock.tick(2);
    await resolveWorkspaceId(ctx, SPACECAT_ORG);
    expect(findById).to.have.been.calledTwice;
  });

  it('keeps separate cache entries per spaceCatId', async () => {
    const findById = sandbox.stub();
    findById.withArgs('org-A').resolves(makeOrg('workspace-A'));
    findById.withArgs('org-B').resolves(makeOrg('workspace-B'));
    const ctx = makeCtx(findById);

    expect(await resolveWorkspaceId(ctx, 'org-A')).to.equal('workspace-A');
    expect(await resolveWorkspaceId(ctx, 'org-B')).to.equal('workspace-B');
    expect(await resolveWorkspaceId(ctx, 'org-A')).to.equal('workspace-A');

    expect(findById).to.have.been.calledTwice;
  });

  it('throws when context is missing the Organization data-access', async () => {
    await expect(resolveWorkspaceId({}, SPACECAT_ORG))
      .to.be.rejectedWith(/Organization data-access not available/);
    await expect(resolveWorkspaceId({ dataAccess: {} }, SPACECAT_ORG))
      .to.be.rejectedWith(/Organization data-access not available/);
  });
});

const BRAND_ID = 'brand-bbb-222';
const SUB_WS = 'subworkspace-ws-777';

function makeBrand(subworkspaceId) {
  return {
    getSemrushSubWorkspaceId: () => subworkspaceId,
  };
}

function makeDualCtx({ brandFindById, orgFindById } = {}) {
  return {
    dataAccess: {
      Brand: { findById: brandFindById },
      Organization: { findById: orgFindById },
    },
  };
}

describe('resolveBrandWorkspace', () => {
  const sandbox = sinon.createSandbox();
  let clock;

  beforeEach(() => {
    clearWorkspaceCache();
    clearBrandWorkspaceCache();
  });

  afterEach(() => {
    if (clock) {
      clock.restore();
      clock = undefined;
    }
    sandbox.restore();
  });

  it('returns subworkspace mode with the brand subworkspace and the resolved parent', async () => {
    const brandFindById = sandbox.stub().resolves(makeBrand(SUB_WS));
    const orgFindById = sandbox.stub().resolves(makeOrg('parent-ws'));
    const ctx = makeDualCtx({ brandFindById, orgFindById });

    const res = await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID);

    // The parent is resolved alongside the sub-workspace so activate can mint a
    // fresh sub-workspace without a second org lookup.
    expect(res).to.deep.equal({
      mode: 'subworkspace', workspaceId: SUB_WS, parentWorkspaceId: 'parent-ws',
    });
  });

  it('bypasses cached brand and parent pointers at a binding-write boundary', async () => {
    const brandFindById = sandbox.stub().resolves(makeBrand(SUB_WS));
    const orgFindById = sandbox.stub().resolves(makeOrg('old-parent'));
    const ctx = makeDualCtx({ brandFindById, orgFindById });
    await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID);
    brandFindById.resolves(makeBrand('writer-child'));
    orgFindById.resolves(makeOrg('writer-parent'));
    expect(await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID, {
      bypassCache: true,
    })).to.deep.equal({
      mode: 'subworkspace', workspaceId: 'writer-child', parentWorkspaceId: 'writer-parent',
    });
    expect(brandFindById).to.have.been.calledTwice;
    expect(orgFindById).to.have.been.calledTwice;
  });

  it('returns flat mode with the org parent workspace when the column is absent', async () => {
    const brandFindById = sandbox.stub().resolves(makeBrand(null));
    const orgFindById = sandbox.stub().resolves(makeOrg('parent-ws'));
    const ctx = makeDualCtx({ brandFindById, orgFindById });

    const res = await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID, { allowFlat: true });

    expect(res).to.deep.equal({
      mode: 'flat', workspaceId: 'parent-ws', parentWorkspaceId: 'parent-ws',
    });
  });

  it('returns flat mode with a null workspace when the org has no parent', async () => {
    const brandFindById = sandbox.stub().resolves(makeBrand(undefined));
    const orgFindById = sandbox.stub().resolves(makeOrg(null));
    const ctx = makeDualCtx({ brandFindById, orgFindById });

    const res = await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID, { allowFlat: true });

    expect(res).to.deep.equal({ mode: 'flat', workspaceId: null, parentWorkspaceId: null });
  });

  it('treats a missing brand row as flat mode', async () => {
    const brandFindById = sandbox.stub().resolves(null);
    const orgFindById = sandbox.stub().resolves(makeOrg('parent-ws'));
    const ctx = makeDualCtx({ brandFindById, orgFindById });

    const res = await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID, { allowFlat: true });

    expect(res).to.deep.equal({
      mode: 'flat', workspaceId: 'parent-ws', parentWorkspaceId: 'parent-ws',
    });
  });

  it('caches the subworkspace lookup over the (short) brand positive TTL window', async () => {
    clock = sinon.useFakeTimers({ now: 0, toFake: ['Date'] });
    const brandFindById = sandbox.stub().resolves(makeBrand(SUB_WS));
    const ctx = makeDualCtx({ brandFindById, orgFindById: sandbox.stub() });

    await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID);
    clock.tick(BRAND_CACHE_TTL_MS - 1);
    await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID);

    expect(brandFindById).to.have.been.calledOnce;
  });

  it('re-reads the brand after the short brand positive TTL expires (bounds cross-instance staleness)', async () => {
    clock = sinon.useFakeTimers({ now: 0, toFake: ['Date'] });
    const brandFindById = sandbox.stub().resolves(makeBrand(SUB_WS));
    const ctx = makeDualCtx({ brandFindById, orgFindById: sandbox.stub() });

    await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID);
    clock.tick(BRAND_CACHE_TTL_MS + 1);
    await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID);

    expect(brandFindById).to.have.been.calledTwice;
  });

  it('gives a flat (no subworkspace) brand the same short TTL, so a worker-bound pointer is seen quickly', async () => {
    clock = sinon.useFakeTimers({ now: 0, toFake: ['Date'] });
    const brandFindById = sandbox.stub().resolves(makeBrand(null));
    const ctx = makeDualCtx({ brandFindById, orgFindById: sandbox.stub().resolves(makeOrg('p')) });

    await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID, { allowFlat: true });
    clock.tick(BRAND_CACHE_TTL_MS - 1);
    await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID, { allowFlat: true });
    expect(brandFindById).to.have.been.calledOnce;
    clock.tick(2);
    await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID, { allowFlat: true });

    expect(brandFindById).to.have.been.calledTwice;
    expect(BRAND_CACHE_TTL_MS).to.be.below(NEG_TTL_MS);
  });

  it('returns flat mode when brandId is blank (no Brand lookup)', async () => {
    const brandFindById = sandbox.stub();
    const ctx = makeDualCtx({ brandFindById, orgFindById: sandbox.stub().resolves(makeOrg('p')) });

    const res = await resolveBrandWorkspace(ctx, SPACECAT_ORG, '', { allowFlat: true });

    expect(res).to.deep.equal({ mode: 'flat', workspaceId: 'p', parentWorkspaceId: 'p' });
    expect(brandFindById).to.not.have.been.called;
  });

  it('evicts the oldest brand entry past MAX_ENTRIES', async () => {
    const brandFindById = sandbox.stub().callsFake((id) => Promise.resolve(makeBrand(`ws-${id}`)));
    const ctx = makeDualCtx({ brandFindById, orgFindById: sandbox.stub() });

    for (let i = 0; i < MAX_ENTRIES + 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await resolveBrandWorkspace(ctx, SPACECAT_ORG, `brand-${i}`);
    }

    // The oldest (brand-0) was evicted, so resolving it again re-reads.
    const callsBefore = brandFindById.callCount;
    await resolveBrandWorkspace(ctx, SPACECAT_ORG, 'brand-0');
    expect(brandFindById.callCount).to.equal(callsBefore + 1);
  });

  it('throws when context is missing the Brand data-access', async () => {
    await expect(resolveBrandWorkspace({ dataAccess: {} }, SPACECAT_ORG, BRAND_ID))
      .to.be.rejectedWith(/Brand data-access not available/);
  });
});

describe('resolveBrandWorkspace flat-mode fence', () => {
  const sandbox = sinon.createSandbox();
  let activeStub;
  let fenced;

  before(async () => {
    fenced = await esmock('../../../src/support/serenity/workspace-resolver.js', {
      '../../../src/support/serenity/serenity-active.js': {
        isSerenityActiveForBrand: (...args) => activeStub(...args),
      },
    });
  });

  beforeEach(() => {
    activeStub = sandbox.stub();
    fenced.clearWorkspaceCache();
    fenced.clearBrandWorkspaceCache();
  });

  afterEach(() => sandbox.restore());

  const ctxFor = (subWs) => makeDualCtx({
    brandFindById: sandbox.stub().resolves(makeBrand(subWs)),
    orgFindById: sandbox.stub().resolves(makeOrg('parent-ws')),
  });

  it('refuses an eligible brand with a NULL pointer, failing closed on the flag read', async () => {
    activeStub.resolves(true);
    const err = await fenced.resolveBrandWorkspace(ctxFor(null), SPACECAT_ORG, BRAND_ID)
      .catch((e) => e);

    expect(err).to.be.instanceOf(fenced.BrandNotProvisionedError);
    expect(err.status).to.equal(409);
    expect(err.code).to.equal('semrushProvisioningIncomplete');
    expect(activeStub.firstCall.args[4]).to.deep.equal({ failClosed: true });
  });

  it('re-reads once before refusing: a pointer bound after the negative was cached passes', async () => {
    activeStub.resolves(true);
    const brandFindById = sandbox.stub();
    brandFindById.onFirstCall().resolves(makeBrand(null));
    brandFindById.onSecondCall().resolves(makeBrand(SUB_WS));
    const ctx = makeDualCtx({
      brandFindById,
      orgFindById: sandbox.stub().resolves(makeOrg('parent-ws')),
    });

    const res = await fenced.resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID);

    expect(res).to.deep.equal({
      mode: 'subworkspace', workspaceId: SUB_WS, parentWorkspaceId: 'parent-ws',
    });
    expect(brandFindById).to.have.been.calledTwice;
    // the refreshed positive is cached, so the next call needs no read at all
    await fenced.resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID);
    expect(brandFindById).to.have.been.calledTwice;
  });

  it('re-reads uncached before refusing, even when a fresh negative is cached', async () => {
    activeStub.resolves(true);
    const brandFindById = sandbox.stub().resolves(makeBrand(null));
    const ctx = makeDualCtx({
      brandFindById,
      orgFindById: sandbox.stub().resolves(makeOrg('parent-ws')),
    });
    // an allowFlat read seeds the negative cache with a NULL pointer
    await fenced.resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID, { allowFlat: true });
    expect(brandFindById).to.have.been.calledOnce;

    await expect(fenced.resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID))
      .to.be.rejectedWith(fenced.BrandNotProvisionedError);

    expect(brandFindById).to.have.been.calledTwice;
  });

  it('fails closed when the uncached re-read throws', async () => {
    activeStub.resolves(true);
    const brandFindById = sandbox.stub();
    brandFindById.onFirstCall().resolves(makeBrand(null));
    brandFindById.onSecondCall().rejects(new Error('re-read failed'));
    const ctx = makeDualCtx({
      brandFindById,
      orgFindById: sandbox.stub().resolves(makeOrg('parent-ws')),
    });

    const err = await fenced.resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID).catch((e) => e);

    expect(err.message).to.equal('re-read failed');
    expect(err).to.not.have.property('code');
  });

  it('refreshes the negative cache entry on a still-NULL re-read', async () => {
    activeStub.resolves(true);
    const brandFindById = sandbox.stub().resolves(makeBrand(null));
    const ctx = makeDualCtx({
      brandFindById,
      orgFindById: sandbox.stub().resolves(makeOrg('parent-ws')),
    });
    await expect(fenced.resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID))
      .to.be.rejectedWith(fenced.BrandNotProvisionedError);
    expect(brandFindById).to.have.been.calledTwice;

    // the refreshed negative serves a non-fenced read without another lookup
    const flat = await fenced.resolveBrandWorkspace(
      ctx,
      SPACECAT_ORG,
      BRAND_ID,
      { allowFlat: true },
    );

    expect(flat.mode).to.equal('flat');
    expect(brandFindById).to.have.been.calledTwice;
  });

  it('propagates a flag-read failure instead of resolving flat', async () => {
    activeStub.rejects(new Error('flag read failed'));
    await expect(fenced.resolveBrandWorkspace(ctxFor(null), SPACECAT_ORG, BRAND_ID))
      .to.be.rejectedWith('flag read failed');
  });

  it('passes when the pointer is set, without reading the flag', async () => {
    const res = await fenced.resolveBrandWorkspace(ctxFor(SUB_WS), SPACECAT_ORG, BRAND_ID);

    expect(res.mode).to.equal('subworkspace');
    expect(activeStub).to.not.have.been.called;
  });

  it('passes flat for a brand that is not serenity-eligible', async () => {
    activeStub.resolves(false);
    const res = await fenced.resolveBrandWorkspace(ctxFor(null), SPACECAT_ORG, BRAND_ID);

    expect(res).to.deep.equal({
      mode: 'flat', workspaceId: 'parent-ws', parentWorkspaceId: 'parent-ws',
    });
  });

  it('allowFlat opts out without reading the flag', async () => {
    const res = await fenced.resolveBrandWorkspace(
      ctxFor(null),
      SPACECAT_ORG,
      BRAND_ID,
      { allowFlat: true },
    );

    expect(res.mode).to.equal('flat');
    expect(activeStub).to.not.have.been.called;
  });

  describe('SERENITY_FLAT_FENCE_DISABLED kill switch', () => {
    const withEnv = (env) => ({ ...ctxFor(null), env });

    it('is default-ON: an unset or non-true value keeps the fence', async () => {
      activeStub.resolves(true);
      await expect(fenced.resolveBrandWorkspace(withEnv({}), SPACECAT_ORG, BRAND_ID))
        .to.be.rejectedWith(fenced.BrandNotProvisionedError);
      fenced.clearWorkspaceCache();
      fenced.clearBrandWorkspaceCache();
      await expect(fenced.resolveBrandWorkspace(
        withEnv({ SERENITY_FLAT_FENCE_DISABLED: 'false' }),
        SPACECAT_ORG,
        BRAND_ID,
      )).to.be.rejectedWith(fenced.BrandNotProvisionedError);
    });

    it("'true' (any case, padded) turns the fence off, resolving flat and warning for an eligible brand", async () => {
      activeStub.resolves(true);
      const log = { warn: sandbox.stub() };
      const res = await fenced.resolveBrandWorkspace(
        withEnv({ SERENITY_FLAT_FENCE_DISABLED: ' TRUE ' }),
        SPACECAT_ORG,
        BRAND_ID,
        { log },
      );
      expect(res.mode).to.equal('flat');
      expect(activeStub.firstCall.args[4]).to.equal(undefined);
      expect(log.warn).to.have.been.calledOnceWithExactly(
        sinon.match(/SERENITY_FLAT_FENCE_DISABLED is letting/),
        { brandId: BRAND_ID, spaceCatId: SPACECAT_ORG },
      );
    });

    it('does not warn when the kill switch is on but the brand is not serenity-active', async () => {
      activeStub.resolves(false);
      const log = { warn: sandbox.stub() };
      const res = await fenced.resolveBrandWorkspace(
        withEnv({ SERENITY_FLAT_FENCE_DISABLED: 'true' }),
        SPACECAT_ORG,
        BRAND_ID,
        { log },
      );
      expect(res.mode).to.equal('flat');
      expect(log.warn).to.not.have.been.called;
    });

    it('does not warn or read the flag for a brand with a sub-workspace pointer', async () => {
      const log = { warn: sandbox.stub() };
      await fenced.resolveBrandWorkspace(
        { ...ctxFor(SUB_WS), env: { SERENITY_FLAT_FENCE_DISABLED: 'true' } },
        SPACECAT_ORG,
        BRAND_ID,
        { log },
      );
      expect(activeStub).to.not.have.been.called;
      expect(log.warn).to.not.have.been.called;
    });

    it('does not warn when allowFlat is passed explicitly', async () => {
      const log = { warn: sandbox.stub() };
      await fenced.resolveBrandWorkspace(
        withEnv({ SERENITY_FLAT_FENCE_DISABLED: 'true' }),
        SPACECAT_ORG,
        BRAND_ID,
        { allowFlat: true, log },
      );
      expect(activeStub).to.not.have.been.called;
      expect(log.warn).to.not.have.been.called;
    });
  });
});

describe('brandNotProvisionedResponse', () => {
  it('logs a warn, records the metric and returns the 409 body', async () => {
    const recordFlatFenceRefused = sinon.stub();
    const mod = await esmock('../../../src/support/serenity/workspace-resolver.js', {
      '../../../src/support/serenity/flat-fence-metrics.js': { recordFlatFenceRefused },
    });
    const log = { warn: sinon.stub() };

    const res = mod.brandNotProvisionedResponse(
      new mod.BrandNotProvisionedError(BRAND_ID),
      { surface: 'serenity', log, spaceCatId: SPACECAT_ORG },
    );

    expect(res.status).to.equal(409);
    expect((await res.json()).error).to.equal('semrushProvisioningIncomplete');
    expect(log.warn).to.have.been.calledOnceWithExactly(
      sinon.match(/^serenity: refusing/),
      { brandUuid: BRAND_ID, spaceCatId: SPACECAT_ORG },
    );
    expect(recordFlatFenceRefused).to.have.been.calledOnceWithExactly('serenity');
  });

  it('tolerates a missing logger', async () => {
    const mod = await esmock('../../../src/support/serenity/workspace-resolver.js', {
      '../../../src/support/serenity/flat-fence-metrics.js': { recordFlatFenceRefused: () => {} },
    });
    const res = mod.brandNotProvisionedResponse(
      new mod.BrandNotProvisionedError(BRAND_ID),
      { surface: 'elements' },
    );
    expect(res.status).to.equal(409);
  });
});
