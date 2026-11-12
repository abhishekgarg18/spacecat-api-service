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

import {
  resolveWorkspaceId,
  resolveBrandWorkspace,
  clearWorkspaceCache,
  clearBrandWorkspaceCache,
  CACHE_TTL_MS,
  BRAND_CACHE_TTL_MS,
  NEG_TTL_MS,
  MAX_ENTRIES,
  BrandNotProvisionedError,
  brandNotProvisionedResponse,
} from '../../../src/support/serenity/workspace-resolver.js';
import { clearSerenityFlagCache } from '../../../src/support/serenity/serenity-active.js';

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
      services: {
        postgrestClient: {
          from: () => ({
            select() { return this; },
            eq() { return this; },
            then(resolve, reject) {
              return Promise.resolve({ data: [], error: null }).then(resolve, reject);
            },
          }),
        },
      },
    },
  };
}

describe('resolveBrandWorkspace', () => {
  const sandbox = sinon.createSandbox();
  let clock;

  beforeEach(() => {
    clearWorkspaceCache();
    clearBrandWorkspaceCache();
    clearSerenityFlagCache();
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

  it('refuses a brand with no child binding', async () => {
    const brandFindById = sandbox.stub().resolves(makeBrand(null));
    const orgFindById = sandbox.stub().resolves(makeOrg('parent-ws'));
    const ctx = makeDualCtx({ brandFindById, orgFindById });

    await expect(resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID))
      .to.be.rejectedWith(BrandNotProvisionedError);
  });

  it('refuses a missing child when the organization also has no root', async () => {
    const brandFindById = sandbox.stub().resolves(makeBrand(undefined));
    const orgFindById = sandbox.stub().resolves(makeOrg(null));
    const ctx = makeDualCtx({ brandFindById, orgFindById });

    await expect(resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID))
      .to.be.rejectedWith(BrandNotProvisionedError);
  });

  it('refuses a missing brand row rather than using the organization root', async () => {
    const brandFindById = sandbox.stub().resolves(null);
    const orgFindById = sandbox.stub().resolves(makeOrg('parent-ws'));
    const ctx = makeDualCtx({ brandFindById, orgFindById });

    await expect(resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID))
      .to.be.rejectedWith(BrandNotProvisionedError);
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

  it('bounds negative child-binding caching for workspace provisioning', async () => {
    clock = sinon.useFakeTimers({ now: 0, toFake: ['Date'] });
    const brandFindById = sandbox.stub().resolves(makeBrand(null));
    const ctx = makeDualCtx({ brandFindById, orgFindById: sandbox.stub().resolves(makeOrg('p')) });

    await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID, { allowUnprovisioned: true });
    clock.tick(BRAND_CACHE_TTL_MS - 1);
    await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID, { allowUnprovisioned: true });
    expect(brandFindById).to.have.been.calledOnce;
    clock.tick(2);
    await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID, { allowUnprovisioned: true });

    expect(brandFindById).to.have.been.calledTwice;
    expect(BRAND_CACHE_TTL_MS).to.be.below(NEG_TTL_MS);
  });

  it('refuses a blank brand identifier without querying Brand', async () => {
    const brandFindById = sandbox.stub();
    const ctx = makeDualCtx({ brandFindById, orgFindById: sandbox.stub().resolves(makeOrg('p')) });

    await expect(resolveBrandWorkspace(ctx, SPACECAT_ORG, ''))
      .to.be.rejectedWith(BrandNotProvisionedError);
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
    const ctx = makeDualCtx({ orgFindById: sandbox.stub().resolves(makeOrg('parent')) });
    delete ctx.dataAccess.Brand;
    await expect(resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID))
      .to.be.rejectedWith(/Brand data-access not available/);
  });

  it('re-reads once before refusing: a pointer bound after the negative was cached passes', async () => {
    const brandFindById = sandbox.stub();
    brandFindById.onFirstCall().resolves(makeBrand(null));
    brandFindById.onSecondCall().resolves(makeBrand(SUB_WS));
    const ctx = makeDualCtx({
      brandFindById,
      orgFindById: sandbox.stub().resolves(makeOrg('parent-ws')),
    });

    const res = await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID);

    expect(res).to.deep.equal({
      mode: 'subworkspace', workspaceId: SUB_WS, parentWorkspaceId: 'parent-ws',
    });
    expect(brandFindById).to.have.been.calledTwice;
    // the refreshed positive is cached, so the next call needs no read at all
    await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID);
    expect(brandFindById).to.have.been.calledTwice;
  });

  it('re-reads uncached before refusing, even when a fresh negative is cached', async () => {
    const brandFindById = sandbox.stub().resolves(makeBrand(null));
    const ctx = makeDualCtx({
      brandFindById,
      orgFindById: sandbox.stub().resolves(makeOrg('parent-ws')),
    });
    await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID, { allowUnprovisioned: true });
    expect(brandFindById).to.have.been.calledOnce;

    await expect(resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID))
      .to.be.rejectedWith(BrandNotProvisionedError);

    expect(brandFindById).to.have.been.calledTwice;
  });

  it('fails closed when the uncached re-read throws', async () => {
    const brandFindById = sandbox.stub();
    brandFindById.onFirstCall().resolves(makeBrand(null));
    brandFindById.onSecondCall().rejects(new Error('re-read failed'));
    const ctx = makeDualCtx({
      brandFindById,
      orgFindById: sandbox.stub().resolves(makeOrg('parent-ws')),
    });

    const err = await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID).catch((e) => e);

    expect(err.message).to.equal('re-read failed');
    expect(err).to.not.have.property('code');
  });

  it('retains a missing child only for provisioning, never as the organization root', async () => {
    const ctx = makeDualCtx({
      brandFindById: sandbox.stub().resolves(makeBrand(null)),
      orgFindById: sandbox.stub().resolves(makeOrg('parent-ws')),
    });
    expect(await resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID, {
      allowUnprovisioned: true,
    })).to.deep.equal({
      mode: 'subworkspace', workspaceId: null, parentWorkspaceId: 'parent-ws',
    });
  });

  it('refuses a child binding that actually names the root', async () => {
    const ctx = makeDualCtx({
      brandFindById: sandbox.stub().resolves(makeBrand('parent-ws')),
      orgFindById: sandbox.stub().resolves(makeOrg('PARENT-WS')),
    });
    await expect(resolveBrandWorkspace(ctx, SPACECAT_ORG, BRAND_ID))
      .to.be.rejectedWith('must not be the organization root');
  });
});

describe('brandNotProvisionedResponse', () => {
  it('logs a warning and returns the 409 body', async () => {
    const log = { warn: sinon.stub() };

    const res = brandNotProvisionedResponse(
      new BrandNotProvisionedError(BRAND_ID),
      { surface: 'serenity', log, spaceCatId: SPACECAT_ORG },
    );

    expect(res.status).to.equal(409);
    expect((await res.json()).error).to.equal('semrushProvisioningIncomplete');
    expect(log.warn).to.have.been.calledOnceWithExactly(
      sinon.match(/^serenity: refusing/),
      { brandUuid: BRAND_ID, spaceCatId: SPACECAT_ORG },
    );
  });

  it('tolerates a missing logger', async () => {
    const res = brandNotProvisionedResponse(
      new BrandNotProvisionedError(BRAND_ID),
      { surface: 'elements' },
    );
    expect(res.status).to.equal(409);
  });
});
