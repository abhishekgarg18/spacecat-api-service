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
import sinonChai from 'sinon-chai';
import sinon from 'sinon';

import {
  claimJobLease, renewJobLease, clearJobLease, newLeaseToken, claimJobForReauth,
} from '../../../src/support/serenity/job-lease.js';

use(chaiAsPromised);
use(sinonChai);

/**
 * A chainable PostgREST fake that records the filter chain and resolves the
 * builder to a configurable `{ data, error }`.
 */
function makeQuery(result) {
  const calls = {
    filters: [], update: null, table: null, select: null,
  };
  const builder = {
    update(u) {
      calls.update = u;
      return builder;
    },
    eq(col, val) {
      calls.filters.push(['eq', col, val]);
      return builder;
    },
    is(col, val) {
      calls.filters.push(['is', col, val]);
      return builder;
    },
    or(expr) {
      calls.filters.push(['or', expr]);
      return builder;
    },
    select(cols) {
      calls.select = cols;
      return Promise.resolve(result);
    },
  };
  const client = {
    from(table) {
      calls.table = table;
      return builder;
    },
  };
  return { client, calls };
}

function makeJob(metadata = {}) {
  let meta = { ...metadata };
  return {
    getId: () => 'job-1',
    getMetadata: () => meta,
    setMetadata: (m) => { meta = m; },
  };
}

function makeContext(client) {
  return {
    dataAccess: { services: { postgrestClient: client } },
    log: { warn: sinon.stub(), info: sinon.stub() },
  };
}

describe('job-lease', () => {
  it('newLeaseToken mints distinct tokens', () => {
    expect(newLeaseToken()).to.be.a('string').with.length.greaterThan(10);
    expect(newLeaseToken()).to.not.equal(newLeaseToken());
  });

  describe('claimJobLease', () => {
    it('wins when the conditional update returns exactly one row, and stamps the lease on the job', async () => {
      const { client, calls } = makeQuery({ data: [{ id: 'job-1' }], error: null });
      const job = makeJob({ jobType: 'x' });

      const won = await claimJobLease(makeContext(client), job, { leaseToken: 'lt', now: 1_000 });

      expect(won).to.equal(true);
      expect(calls.table).to.equal('async_jobs');
      // The CAS guard accepts a free lease or this delivery's exact token.
      expect(calls.filters).to.deep.include(['eq', 'id', 'job-1']);
      expect(calls.filters).to.deep.include(['eq', 'status', 'IN_PROGRESS']);
      expect(calls.filters).to.deep.include(['is', 'metadata->>csvFailureAlertedAt', null]);
      const leaseGuard = calls.filters.find(([op]) => op === 'or')?.[1];
      expect(leaseGuard).to.match(/metadata->lease\.is\.null/);
      expect(leaseGuard).to.match(/metadata->lease->>expiresAt\.lt\./);
      expect(leaseGuard).to.match(/metadata->lease->>token\.eq\.lt$/);
      // Lease reflected onto the in-memory job.
      expect(job.getMetadata().lease.token).to.equal('lt');
    });

    it('reclaims with the same token after an ambiguous committed claim response', async () => {
      const { client, calls } = makeQuery({ data: [{ id: 'job-1' }], error: null });
      const job = makeJob({
        jobType: 'x',
        lease: { token: 'same-delivery', expiresAt: '2099-01-01T00:00:00.000Z' },
      });

      const won = await claimJobLease(makeContext(client), job, {
        leaseToken: 'same-delivery',
        now: 1_000,
      });

      expect(won).to.equal(true);
      const leaseGuard = calls.filters.find(([op]) => op === 'or')?.[1];
      expect(leaseGuard).to.match(/metadata->lease->>token\.eq\.same-delivery$/);
      expect(job.getMetadata().lease.token).to.equal('same-delivery');
    });

    it('loses when another delivery holds the live lease', async () => {
      const { client, calls } = makeQuery({ data: [], error: null });
      const job = makeJob({
        lease: { token: 'other-delivery', expiresAt: '2099-01-01T00:00:00.000Z' },
      });
      const won = await claimJobLease(makeContext(client), job, { leaseToken: 'this-delivery' });
      expect(won).to.equal(false);
      const leaseGuard = calls.filters.find(([op]) => op === 'or')?.[1];
      expect(leaseGuard).to.match(/metadata->lease->>token\.eq\.this-delivery$/);
      expect(leaseGuard).to.not.include('metadata->lease->>token.eq.other-delivery');
      expect(job.getMetadata().lease.token).to.equal('other-delivery');
    });

    it('reclaims an alert-claimed stuck job using the marker snapshot without clearing it', async () => {
      const { client, calls } = makeQuery({ data: [{ id: 'job-1' }], error: null });
      const alertedAt = '2026-10-07T12:00:00.000Z';
      const job = makeJob({ jobType: 'serenity-classify-prompts', csvFailureAlertedAt: alertedAt });

      expect(await claimJobLease(makeContext(client), job, { leaseToken: 'late-delivery', now: 2_000 })).to.equal(true);

      expect(calls.filters).to.deep.include(['eq', 'metadata->>csvFailureAlertedAt', alertedAt]);
      expect(calls.filters).not.to.deep.include(['is', 'metadata->>csvFailureAlertedAt', null]);
      expect(job.getMetadata().csvFailureAlertedAt).to.equal(alertedAt);
      expect(job.getMetadata().lease.token).to.equal('late-delivery');
    });

    it('throws (fail-closed) when there is no PostgREST client', async () => {
      const job = makeJob();
      await expect(claimJobLease({ dataAccess: { services: {} }, log: {} }, job, { leaseToken: 'lt' }))
        .to.be.rejectedWith(/PostgREST client unavailable/);
    });

    it('preserves a status-zero fetch failure while failing closed', async () => {
      const { client } = makeQuery({ data: null, error: { message: 'fetch failed' }, status: 0 });
      const job = makeJob();
      const error = await claimJobLease(makeContext(client), job, { leaseToken: 'lt' })
        .then(() => null, (failure) => failure);
      expect(error).to.be.instanceOf(Error);
      expect(error.message).to.match(/lease claim query failed/);
      expect(error.status).to.equal(0);
      expect(job.getMetadata().lease).to.equal(undefined);
    });
  });

  describe('renewJobLease', () => {
    it('renews on the matching lease token', async () => {
      const { client, calls } = makeQuery({ data: [{ id: 'job-1' }], error: null });
      const job = makeJob({ lease: { token: 'lt', expiresAt: 'old' } });
      const ok = await renewJobLease(makeContext(client), job, { leaseToken: 'lt', now: 5_000 });
      expect(ok).to.equal(true);
      expect(calls.filters).to.deep.include(['eq', 'metadata->lease->>token', 'lt']);
    });

    it('is best-effort: returns false and swallows a query error', async () => {
      const { client } = makeQuery({ data: null, error: { message: 'x' } });
      const job = makeJob({ lease: { token: 'lt' } });
      expect(await renewJobLease(makeContext(client), job, { leaseToken: 'lt' })).to.equal(false);
    });

    it('returns false with no client', async () => {
      const job = makeJob();
      expect(await renewJobLease({ dataAccess: {} }, job, { leaseToken: 'lt' })).to.equal(false);
    });
  });

  describe('claimJobForReauth', () => {
    it('wins the CAS on FAILED + error.code=NEEDS_REAUTH → IN_PROGRESS', async () => {
      const { client, calls } = makeQuery({ data: [{ id: 'job-1' }], error: null });
      const won = await claimJobForReauth(makeContext(client), 'job-1');
      expect(won).to.equal(true);
      expect(calls.table).to.equal('async_jobs');
      expect(calls.update).to.deep.equal({ status: 'IN_PROGRESS' });
      expect(calls.filters).to.deep.include(['eq', 'id', 'job-1']);
      expect(calls.filters).to.deep.include(['eq', 'status', 'FAILED']);
      expect(calls.filters).to.deep.include(['eq', 'error->>code', 'NEEDS_REAUTH']);
    });

    it('loses (0 rows) when the job is not in the NEEDS_REAUTH state', async () => {
      const { client } = makeQuery({ data: [], error: null });
      expect(await claimJobForReauth(makeContext(client), 'job-1')).to.equal(false);
    });

    it('throws when the claim query errors', async () => {
      const { client } = makeQuery({ data: null, error: { message: 'boom' } });
      await expect(claimJobForReauth(makeContext(client), 'job-1'))
        .to.be.rejectedWith(/reauth claim query failed/);
    });
  });

  describe('clearJobLease', () => {
    it('removes the lease from in-memory metadata, keeping everything else', () => {
      const job = makeJob({ jobType: 'x', lease: { token: 'lt' }, foo: 'bar' });
      clearJobLease(job);
      expect(job.getMetadata()).to.deep.equal({ jobType: 'x', foo: 'bar' });
    });
  });
});
