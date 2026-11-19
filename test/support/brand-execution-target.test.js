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
import esmock from 'esmock';
import { readPrimarySiteExecutionBinding } from '../../src/support/brands-storage.js';
import {
  createBrandTargetError, isBrandTargetError, BRAND_TARGET_REASONS, IMPLICIT_BRAND_INACTIVE,
} from '../../src/support/brand-target-error.js';
import * as brandAuditTypes from '../../src/support/brand-audit-types.js';

use(chaiAsPromised);

describe('brand execution target', () => {
  const ORG = '11111111-1111-4111-8111-111111111111';
  const SITE = '22222222-2222-4222-8222-222222222222';
  const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  let sandbox;
  let resolve;
  let identity;
  let related;
  let binding;
  let site;
  let context;
  let brand;

  before(async () => {
    ({ resolveBrandExecutionTarget: resolve } = await esmock(
      '../../src/support/brand-execution-target.js',
      {
        '../../src/support/brands-storage.js': {
          getBrandIdentity: (...args) => identity(...args),
          getBrandSiteMembership: (...args) => related(...args),
          readPrimarySiteExecutionBinding: (...args) => binding(...args),
        },
      },
    ));
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    brand = {
      id: A, name: 'A', status: 'active', baseSiteId: SITE,
    };
    identity = sandbox.stub().resolves(brand);
    related = sandbox.stub().resolves(null);
    binding = sandbox.stub().resolves({ count: 1, brand });
    site = { getId: () => SITE, getOrganizationId: () => ORG };
    context = { dataAccess: { services: { postgrestClient: { from: sandbox.stub() } } } };
  });

  afterEach(() => sandbox.restore());

  it('exports the complete brand-scoped audit taxonomy from its single source', () => {
    expect(brandAuditTypes.BRAND_SCOPED_AUDIT_TYPES).to.deep.equal([
      'offsite-brand-presence', 'cited-analysis', 'reddit-analysis', 'youtube-analysis',
      'wikipedia-analysis', 'offsite-linkedin-analysis', 'brand-claims', 'llmo-customer-analysis',
    ]);
  });

  [
    {
      label: 'invalid site UUID', siteId: 'not-a-uuid', organizationId: ORG, operation: 'offsite',
    },
    {
      label: 'missing organization', siteId: SITE, organizationId: null, operation: 'offsite',
    },
    {
      label: 'invalid organization UUID', siteId: SITE, organizationId: 'not-a-uuid', operation: 'offsite',
    },
    {
      label: 'unknown operation', siteId: SITE, organizationId: ORG, operation: 'unknown',
    },
  ].forEach(({
    label, siteId, organizationId, operation,
  }) => {
    it(`rejects ${label} before any target lookup`, async () => {
      site = { getId: () => siteId, getOrganizationId: () => organizationId };
      await expect(resolve(context, site, { brandId: A, operation }))
        .to.be.rejectedWith('Invalid brand execution target.')
        .and.eventually.include({ status: 422, code: 'brand_target_invalid', retryable: false });
      sinon.assert.notCalled(identity);
      sinon.assert.notCalled(binding);
      sinon.assert.notCalled(related);
    });
  });

  it('keeps the requested sibling without a site-wide winner lookup', async () => {
    expect(await resolve(context, site, { brandId: A.toUpperCase() }))
      .to.deep.equal({
        organizationId: ORG, siteId: SITE, brandId: A, brand,
      });
    expect(identity.firstCall.args).to.deep.equal([
      ORG, A, context.dataAccess.services.postgrestClient,
    ]);
    expect(binding.called).to.equal(false);
  });

  it('preserves legacy inference only for a unique active primary', async () => {
    expect((await resolve(context, site)).brandId).to.equal(A);
    expect(identity.called).to.equal(false);
  });

  it('retains the deprecated lifecycle reason alias as the registry value', () => {
    expect(IMPLICIT_BRAND_INACTIVE).to.equal(BRAND_TARGET_REASONS.IMPLICIT_BRAND_INACTIVE);
  });

  it('preserves the original cause when adding an optional lifecycle reason', () => {
    const cause = new Error('private cause');
    const error = createBrandTargetError('Safe refusal', 422, 'brand_target_invalid', {
      cause, reason: BRAND_TARGET_REASONS.IMPLICIT_BRAND_INACTIVE,
    });
    expect(error).to.include({
      cause,
      reason: BRAND_TARGET_REASONS.IMPLICIT_BRAND_INACTIVE,
      brandTargetError: true,
      retryable: false,
    });
  });

  [new Error('private cause'), new Error('private cause', { cause: new Error('nested cause') })].forEach((cause, index) => {
    it(`rejects a positional Error ${index} without losing its original identity`, () => {
      expect(() => createBrandTargetError('Safe refusal', 503, 'brand_target_lookup_unavailable', cause))
        .to.throw(TypeError, 'Pass error causes as { cause }, not a positional Error.')
        .with.property('cause', cause);
    });
  });

  ['pending', 'inactive'].forEach((status) => {
    it(`classifies an implicit ${status} primary without customer-facing operator advice`, async () => {
      binding.resolves({ count: 1, brand: { ...brand, status } });
      await expect(resolve(context, site, { allowUnboundSite: true }))
        .to.be.rejectedWith('Implicit execution requires a unique active primary brand.')
        .and.eventually.include({
          message: 'Implicit execution requires a unique active primary brand.',
          status: 422,
          code: 'brand_target_invalid',
          reason: BRAND_TARGET_REASONS.IMPLICIT_BRAND_INACTIVE,
        });
    });
  });

  it('preserves the complete linked-target guidance for an implicit offsite refusal', async () => {
    binding.resolves({ count: 1, brand: { ...brand, status: 'inactive' } });
    await expect(resolve(context, site, { operation: 'offsite', allowUnboundSite: true }))
      .to.be.rejectedWith('Implicit execution requires a unique active primary brand.')
      .and.eventually.include({
        message: 'Implicit execution requires a unique active primary brand. Specify a brand ID for linked targets.',
        status: 422,
        reason: BRAND_TARGET_REASONS.IMPLICIT_BRAND_INACTIVE,
      });
  });

  it('does not classify a missing implicit primary as inactive', async () => {
    binding.resolves({ count: 0, brand: null });
    await expect(resolve(context, site))
      .to.be.rejectedWith('Implicit execution requires a unique active primary brand.')
      .and.eventually.not.have.property('reason');
  });

  it('preserves explicitly allowed unbound primary onboarding', async () => {
    binding.resolves({ count: 0, brand: null });
    expect(await resolve(context, site, { allowUnboundSite: true }))
      .to.deep.equal({ organizationId: ORG, siteId: SITE });
  });

  it('rejects a sole implicit primary with null status rather than treating it as active', async () => {
    binding.resolves({ count: 1, brand: { ...brand, status: null } });
    await expect(resolve(context, site))
      .to.be.rejectedWith('Implicit execution requires a unique active primary brand.')
      .and.eventually.include({
        status: 422, code: 'brand_target_invalid', retryable: false, reason: BRAND_TARGET_REASONS.IMPLICIT_BRAND_INACTIVE,
      });
    sinon.assert.calledOnce(binding);
    sinon.assert.notCalled(identity);
  });

  it('requires selection on sharing instead of choosing an ordered sibling', async () => {
    binding.resolves({ count: 2, brand: null });
    await expect(resolve(context, site)).to.be.rejectedWith('explicit brand ID')
      .and.eventually.include({ status: 409, code: 'brand_site_ambiguous', retryable: false });
  });

  ['pending', 'inactive', 'deleted', null, undefined].forEach((status) => {
    it(`rejects ${String(status)} lifecycle before execution`, async () => {
      identity.resolves({ ...brand, status });
      await expect(resolve(context, site, { brandId: A }))
        .to.be.rejectedWith('Active brand target not found')
        .and.eventually.not.have.property('reason');
    });
  });

  ['', null, 'not-a-uuid', {}, 1].forEach((brandId) => {
    it(`rejects invalid explicit identity ${JSON.stringify(brandId)}`, async () => {
      await expect(resolve(context, site, { brandId })).to.be.rejectedWith('must be a UUID')
        .and.eventually.not.have.property('reason');
      expect(identity.called).to.equal(false);
      expect(binding.called).to.equal(false);
    });
  });

  it('does not substitute a sibling for an absent or cross-org target', async () => {
    identity.resolves(null);
    await expect(resolve(context, site, { brandId: B }))
      .to.be.rejectedWith('Active brand target not found')
      .and.eventually.not.have.property('reason');
    expect(binding.called).to.equal(false);
  });

  it('rejects detached primary targets', async () => {
    identity.resolves({ ...brand, baseSiteId: B });
    await expect(resolve(context, site, { brandId: A })).to.be.rejectedWith('does not belong');
    expect(related.called).to.equal(false);
  });

  it('admits an explicitly requested product-visible offsite link only for offsite work', async () => {
    identity.resolves({ ...brand, baseSiteId: B });
    related.resolves({ ...brand, baseSiteId: B, siteIds: [SITE] });
    expect((await resolve(context, site, { brandId: A, operation: 'offsite' })).brandId)
      .to.equal(A);
    await expect(resolve(context, site, { brandId: A, operation: 'primary' }))
      .to.be.rejectedWith('does not belong');
  });

  it('rejects a backend-only mirror that is not product-visible', async () => {
    identity.resolves({ ...brand, baseSiteId: B });
    related.resolves({ ...brand, baseSiteId: B, siteIds: [] });
    await expect(resolve(context, site, { brandId: A, operation: 'offsite' }))
      .to.be.rejectedWith('does not belong');
  });

  it('rejects classic on a shared site even when its requested brand is valid', async () => {
    binding.resolves({ count: 2, brand: null });
    await expect(resolve(context, site, { brandId: A, operation: 'classic' }))
      .to.be.rejectedWith('Classic brand presence is not supported')
      .and.eventually.include({ brandTargetError: true, code: 'classic_shared_primary_unsupported' });
  });

  it('rejects classic when the sole binding belongs to another brand', async () => {
    binding.resolves({ count: 1, brand: { ...brand, id: B } });
    await expect(resolve(context, site, { brandId: A, operation: 'classic' }))
      .to.be.rejectedWith('Classic brand presence is not supported')
      .and.eventually.include({ brandTargetError: true, code: 'classic_shared_primary_unsupported' });
  });

  it('distinguishes a marked target error from provider error codes', () => {
    expect(isBrandTargetError({ brandTargetError: true })).to.equal(true);
    ['true', 1, {}, false, null].forEach((brandTargetError) => {
      expect(isBrandTargetError({ brandTargetError })).to.equal(false);
    });
    expect(isBrandTargetError({ code: 'brand_target_invalid' })).to.equal(false);
    expect(isBrandTargetError(null)).to.equal(false);
  });

  it('preserves single-brand classic without a second inference lookup', async () => {
    expect((await resolve(context, site, { operation: 'classic' })).brandId).to.equal(A);
    expect(binding.callCount).to.equal(1);
  });

  ['identity', 'binding', 'related'].forEach((phase) => {
    it(`makes ${phase} lookup failures retryable without exposing provider text`, async () => {
      const failure = new Error('private provider detail');
      if (phase === 'identity') {
        identity.rejects(failure);
      }
      if (phase === 'binding') {
        binding.rejects(failure);
      }
      if (phase === 'related') {
        identity.resolves({ ...brand, baseSiteId: B });
        related.rejects(failure);
      }
      const options = phase === 'binding' ? {} : { brandId: A, operation: 'offsite' };
      try {
        await resolve(context, site, options);
        expect.fail('Expected lookup failure');
      } catch (error) {
        expect(error).to.include({ status: 503, retryable: true, cause: failure });
        expect(error.message).not.to.include('private provider detail');
      }
    });
  });

  it('fails explicitly when storage is missing', async () => {
    context.dataAccess.services = {};
    await expect(resolve(context, site, { brandId: A }))
      .to.be.rejectedWith('Brand storage is unavailable');
  });

  describe('primary binding storage seam', () => {
    let query;
    let client;
    let reply;

    beforeEach(() => {
      reply = { data: [{ id: A, site_id: SITE, status: 'active' }], count: 1, error: null };
      query = {
        select: sandbox.stub().returnsThis(),
        eq: sandbox.stub().returnsThis(),
        or: sandbox.stub().returnsThis(),
        limit: sandbox.stub().callsFake(async () => reply),
      };
      client = { from: sandbox.stub().returns(query) };
    });

    it('checks org and primary binding with an exact count and bounded payload', async () => {
      const result = await readPrimarySiteExecutionBinding(ORG, SITE, client);
      expect(result.count).to.equal(1);
      expect(result.brand).to.include({ id: A, baseSiteId: SITE, status: 'active' });
      expect(client.from.firstCall.args).to.deep.equal(['brands']);
      expect(query.eq.args).to.deep.equal([['organization_id', ORG], ['site_id', SITE]]);
      expect(query.select.firstCall.args[1]).to.deep.equal({ count: 'exact' });
      expect(query.or.firstCall.args).to.deep.equal(['status.is.null,status.neq.deleted']);
      expect(query.limit.firstCall.args).to.deep.equal([2]);
    });

    it('detects sharing even when the transport returns only one row', async () => {
      reply.count = 2;
      expect(await readPrimarySiteExecutionBinding(ORG, SITE, client))
        .to.deep.equal({ count: 2, brand: null });
    });

    it('uses an exact shared count only for rejection, even without returned rows', async () => {
      reply.count = 2;
      reply.data = [];
      expect(await readPrimarySiteExecutionBinding(ORG, SITE, client))
        .to.deep.equal({ count: 2, brand: null });
    });

    [
      { label: 'non-array data', data: {}, count: 1 },
      { label: 'null data', data: null, count: 0 },
      { label: 'a row despite zero count', data: [{ id: A }], count: 0 },
    ].forEach(({ label, data, count }) => {
      it(`rejects incomplete binding with ${label}`, async () => {
        Object.assign(reply, { data, count });
        await expect(readPrimarySiteExecutionBinding(ORG, SITE, client))
          .to.be.rejectedWith('Incomplete')
          .and.eventually.include({ brandLookupCategory: 'incomplete_binding' });
      });
    });

    [null, undefined, -1, NaN, Infinity, 1.5].forEach((count) => {
      it(`rejects an invalid count ${String(count)}`, async () => {
        reply.count = count;
        await expect(readPrimarySiteExecutionBinding(ORG, SITE, client))
          .to.be.rejectedWith('Incomplete');
      });
    });

    it('rejects a missing unique row rather than inferring no owner', async () => {
      reply.data = [];
      await expect(readPrimarySiteExecutionBinding(ORG, SITE, client))
        .to.be.rejectedWith('Incomplete');
    });

    it('propagates provider errors', async () => {
      reply.error = { message: 'database unavailable' };
      await expect(readPrimarySiteExecutionBinding(ORG, SITE, client))
        .to.be.rejectedWith('Failed to read primary-site execution binding');
    });
  });
});
