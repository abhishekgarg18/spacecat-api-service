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
import assert from 'node:assert/strict';
import sinon from 'sinon';
import esmock from 'esmock';
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { readBrandProfile } from '../../src/support/brand-profile-storage.js';

describe('brand-profile reads', () => {
  const target = {
    siteId: '11111111-1111-4111-8111-111111111111',
    organizationId: '22222222-2222-4222-8222-222222222222',
    brandId: '33333333-3333-4333-8333-333333333333',
  };
  let context;
  let site;
  let row;
  let binding;
  let record;
  let query;
  let resolved;
  let readWithResolvedTarget;
  before(async () => {
    ({ readBrandProfile: readWithResolvedTarget } = await esmock('../../src/support/brand-profile-storage.js', {
      '../../src/support/brand-execution-target.js': {
        resolveBrandExecutionTarget: async () => resolved,
      },
    }));
  });

  beforeEach(() => {
    resolved = undefined;
    row = { id: target.brandId, site_id: target.siteId, status: 'active' };
    binding = { data: [row], count: 1, error: null };
    record = {
      schemaVersion: 1,
      ...target,
      executionId: 'execution',
      profile: { version: 1, main_profile: { brand_name: 'A' } },
    };
    query = {
      select: sinon.stub().returnsThis(),
      eq: sinon.stub().returnsThis(),
      or: sinon.stub().returnsThis(),
      limit: async () => binding,
      maybeSingle: async () => ({ data: row, error: null }),
    };
    site = {
      getId: () => target.siteId,
      getOrganizationId: () => target.organizationId,
      getConfig: sinon.stub().returns({ getBrandProfile: () => ({ legacy: true }) }),
    };
    context = {
      dataAccess: { services: { postgrestClient: { from: () => query } } },
      s3: {
        GetObjectCommand,
        s3Bucket: 'local-test-only',
        s3Client: {
          send: sinon.stub().callsFake(async () => ({
            Body: { transformToString: async () => JSON.stringify(record) },
          })),
        },
      },
    };
  });

  it('reads only the explicitly selected brand and retains response content', async () => {
    const result = await readBrandProfile(context, site, target.brandId);
    assert.deepEqual(result, record.profile);
    assert.equal(
      context.s3.s3Client.send.firstCall.args[0].input.Key,
      `brand_profiles/org_${target.organizationId}/brand_${target.brandId}/profile.json`,
    );
    assert.equal(site.getConfig.callCount, 0);
  });

  ['selected', 'record'].forEach((uppercased) => {
    it(`preserves resolved key casing when the ${uppercased} brand UUID is uppercase`, async () => {
      const brandId = 'a3333333-3333-4333-8333-333333333333';
      row.id = uppercased === 'selected' ? brandId.toUpperCase() : brandId;
      record.brandId = uppercased === 'record' ? brandId.toUpperCase() : brandId;
      assert.deepEqual(await readBrandProfile(context, site, row.id), record.profile);
      assert.equal(
        context.s3.s3Client.send.firstCall.args[0].input.Key,
        `brand_profiles/org_${target.organizationId}/brand_${row.id}/profile.json`,
      );
      assert.equal(site.getConfig.callCount, 0);
    });
  });

  [false, true].forEach((missing) => {
    it(`does not mutate a frozen resolved target when the scoped profile is ${missing ? 'missing' : 'stored'}`, async () => {
      row.id = 'a3333333-3333-4333-8333-333333333333';
      record.brandId = row.id;
      resolved = Object.freeze({ ...target, brandId: row.id.toUpperCase() });
      if (missing) {
        context.s3.s3Client.send.rejects(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));
      }
      assert.deepEqual(
        await readWithResolvedTarget(context, site),
        missing ? { legacy: true } : record.profile,
      );
      assert.equal(
        context.s3.s3Client.send.firstCall.args[0].input.Key,
        `brand_profiles/org_${target.organizationId}/brand_${resolved.brandId}/profile.json`,
      );
      assert.equal(site.getConfig.callCount, missing ? 1 : 0);
    });
  });

  [null, 123].forEach((brandId) => {
    it(`keeps a malformed stored brand UUID ${brandId} a typed identity refusal`, async () => {
      record.brandId = brandId;
      await assert.rejects(readBrandProfile(context, site), {
        status: 409, code: 'brand_profile_identity_mismatch',
      });
      assert.equal(site.getConfig.callCount, 0);
    });
  });

  it('infers a unique primary for legacy site-only requests', async () => {
    assert.deepEqual(await readBrandProfile(context, site), record.profile);
  });

  it('never mistakes an empty transport response for a missing scoped object', async () => {
    context.s3.s3Client.send.resolves(undefined);
    await assert.rejects(readBrandProfile(context, site), { status: 503 });
    assert.equal(site.getConfig.callCount, 0);
  });

  it('preserves the existing ASO profile when the Site has no Brand row', async () => {
    row = null;
    binding = { data: [], count: 0, error: null };
    delete context.s3;
    assert.deepEqual(await readBrandProfile(context, site), { legacy: true });
    assert.equal(site.getConfig.callCount, 1);
  });

  it('returns no profile for an unbound Site without a legacy profile', async () => {
    row = null;
    binding = { data: [], count: 0, error: null };
    site.getConfig.returns({ getBrandProfile: () => null });
    assert.equal(await readBrandProfile(context, site), null);
    assert.equal(context.s3.s3Client.send.callCount, 0);
  });

  it('does not hide an unbound-target lookup failure behind a legacy profile', async () => {
    binding = { data: [], count: 0, error: new Error('unavailable') };
    await assert.rejects(readBrandProfile(context, site), { status: 503 });
    assert.equal(site.getConfig.callCount, 0);
  });

  ['pending', 'inactive', null].forEach((status) => {
    it(`does not downgrade a ${status} binding to a site-only read`, async () => {
      row.status = status;
      await assert.rejects(readBrandProfile(context, site), { status: 422 });
      assert.equal(site.getConfig.callCount, 0);
    });
  });

  it('rejects implicit shared-site reads', async () => {
    binding.count = 2;
    binding.data = [row, { ...row, id: target.siteId }];
    await assert.rejects(readBrandProfile(context, site), { status: 409 });
    assert.equal(context.s3.s3Client.send.callCount, 0);
  });

  it('allows read-only legacy fallback only for the exact unique active primary', async () => {
    context.s3.s3Client.send.rejects(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));
    assert.deepEqual(await readBrandProfile(context, site, target.brandId), { legacy: true });
    binding.count = 2;
    assert.equal(await readBrandProfile(context, site, target.brandId), null);
    assert.equal(site.getConfig.callCount, 1);
  });

  ['selected', 'binding'].forEach((uppercased) => {
    it(`preserves fallback when only the ${uppercased} UUID casing differs`, async () => {
      row.id = 'a3333333-3333-4333-8333-333333333333';
      const currentPrimary = { ...row };
      if (uppercased === 'selected') {
        row.id = row.id.toUpperCase();
      } else {
        currentPrimary.id = currentPrimary.id.toUpperCase();
      }
      binding.data = [currentPrimary];
      context.s3.s3Client.send.rejects(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));
      assert.deepEqual(await readBrandProfile(context, site, row.id), { legacy: true });
    });
  });

  it('does not fall back to legacy state when S3 is unavailable', async () => {
    context.s3.s3Client.send.rejects(new Error('storage unavailable'));
    await assert.rejects(readBrandProfile(context, site, target.brandId), { status: 503 });
    assert.equal(site.getConfig.callCount, 0);
  });

  it('classifies body-stream failures as retryable without legacy fallback', async () => {
    const cause = new Error('body stream unavailable');
    context.s3.s3Client.send.resolves({
      Body: { transformToString: async () => { throw cause; } },
    });
    await assert.rejects(readBrandProfile(context, site, target.brandId), {
      status: 503, code: 'brand_profile_storage_unavailable', retryable: true, cause,
    });
    assert.equal(site.getConfig.callCount, 0);
  });

  it('fails closed when the fresh legacy-fallback binding lookup fails', async () => {
    context.s3.s3Client.send.rejects(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));
    binding.error = new Error('binding unavailable');
    await assert.rejects(readBrandProfile(context, site, target.brandId), {
      status: 503, code: 'brand_target_lookup_unavailable', retryable: true,
    });
    assert.equal(context.s3.s3Client.send.callCount, 1);
    assert.equal(site.getConfig.callCount, 0);
  });

  [
    ['changed primary', (primary) => ({ ...primary, id: target.siteId })],
    ['inactive primary', (primary) => ({ ...primary, status: 'inactive' })],
    ['removed primary', () => null],
  ].forEach(([name, currentPrimary]) => {
    it(`never exposes legacy state after a ${name} is observed on recheck`, async () => {
      context.s3.s3Client.send.rejects(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));
      const current = currentPrimary(row);
      binding.data = current ? [current] : [];
      binding.count = binding.data.length;
      assert.equal(await readBrandProfile(context, site, target.brandId), null);
      assert.equal(context.s3.s3Client.send.callCount, 1);
      assert.equal(site.getConfig.callCount, 0);
    });
  });

  it('rejects stored sibling identity and never returns its profile', async () => {
    record.brandId = target.siteId;
    await assert.rejects(readBrandProfile(context, site, target.brandId), { status: 409 });
    assert.equal(site.getConfig.callCount, 0);
  });

  it('never mistakes a missing bucket for a missing object and falls back to Site', async () => {
    context.s3.s3Client.send.rejects(Object.assign(new Error('bucket missing'), {
      name: 'NoSuchBucket', $metadata: { httpStatusCode: 404 },
    }));
    await assert.rejects(readBrandProfile(context, site, target.brandId), { status: 503 });
    assert.equal(site.getConfig.callCount, 0);
  });

  it('classifies corrupt stored JSON as a terminal integrity failure', async () => {
    context.s3.s3Client.send.resolves({ Body: { transformToString: async () => 'invalid-json' } });
    await assert.rejects(readBrandProfile(context, site, target.brandId), {
      status: 409, retryable: false,
    });
    assert.equal(site.getConfig.callCount, 0);
  });

  it('rejects deleted and detached targets before reading S3', async () => {
    row.status = 'deleted';
    await assert.rejects(readBrandProfile(context, site, target.brandId), { status: 422 });
    row.status = 'active';
    row.site_id = null;
    await assert.rejects(readBrandProfile(context, site, target.brandId), { status: 422 });
    assert.equal(context.s3.s3Client.send.callCount, 0);
  });

  it('does not treat missing storage configuration as a missing profile', async () => {
    delete context.s3;
    await assert.rejects(readBrandProfile(context, site, target.brandId), { status: 503 });
  });
});
