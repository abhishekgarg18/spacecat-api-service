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

import {
  setClaimDismissalState,
  readDismissedClaimKeysForReport,
} from '../../src/support/claim-dismissal.js';

use(sinonChai);
use(chaiAsPromised);

const ORG = '11111111-1111-4111-8111-111111111111';
const BRAND = '22222222-2222-4222-8222-222222222222';
const SITE = '33333333-3333-4333-8333-333333333333';
const DECIDED_AT = '2026-10-18T12:00:00.000Z';

/** Chainable `.from().select().eq()...` proxy resolving to {data, error}. */
function createChainableQuery(resolveWith = { data: [], error: null }) {
  const handler = {
    get(target, prop) {
      if (prop === 'then') {
        return (resolve) => resolve(resolveWith);
      }
      return sinon.stub().returns(new Proxy({}, handler));
    },
  };
  return new Proxy({}, handler);
}

describe('claim-dismissal persistence', () => {
  describe('setClaimDismissalState', () => {
    const base = {
      organizationId: ORG,
      brandId: BRAND,
      siteId: SITE,
      reportId: 'r-abc123',
      claimKey: 'c-def456',
      isDismissed: true,
      decidedAt: DECIDED_AT,
    };

    it('calls wrpc_set_claim_dismissal with p_* params and returns the authoritative row', async () => {
      const rpc = sinon.stub().resolves({
        data: [{
          is_dismissed: true,
          reason: 'inaccurate',
          claim_text: 'Acme is cheap',
          claim_fingerprint: 'f-123',
          decided_at: DECIDED_AT,
        }],
        error: null,
      });
      const result = await setClaimDismissalState({
        ...base,
        reason: 'inaccurate',
        claimText: 'Acme is cheap',
        claimFingerprint: 'f-123',
        decidedBy: 'actor-1',
        postgrestClient: { rpc },
      });

      expect(rpc).to.have.been.calledOnceWith('wrpc_set_claim_dismissal', {
        p_organization_id: ORG,
        p_brand_id: BRAND,
        p_site_id: SITE,
        p_report_id: 'r-abc123',
        p_claim_key: 'c-def456',
        p_is_dismissed: true,
        p_decided_at: DECIDED_AT,
        p_decided_by: 'actor-1',
        p_reason: 'inaccurate',
        p_reason_note: null,
        p_claim_text: 'Acme is cheap',
        p_claim_fingerprint: 'f-123',
      });
      expect(result).to.deep.equal({
        isDismissed: true,
        reason: 'inaccurate',
        claimText: 'Acme is cheap',
        claimFingerprint: 'f-123',
        decidedAt: DECIDED_AT,
      });
    });

    it('reflects a newer-decision-won outcome (restore) from the returned row', async () => {
      // RPC applied an earlier restore; a stale dismiss retry returns the current restored row.
      const rpc = sinon.stub().resolves({
        data: [{
          is_dismissed: false, reason: null, claim_text: 'Acme is cheap', claim_fingerprint: 'f-123', decided_at: DECIDED_AT,
        }],
        error: null,
      });
      const result = await setClaimDismissalState({ ...base, postgrestClient: { rpc } });
      expect(result.isDismissed).to.equal(false);
      expect(result.claimText).to.equal('Acme is cheap');
    });

    it('accepts a single-object RPC result and defaults missing optional fields to null', async () => {
      const rpc = sinon.stub().resolves({ data: { is_dismissed: true, decided_at: '2026-10-29T12:00:00Z' }, error: null });
      const result = await setClaimDismissalState({ ...base, postgrestClient: { rpc } });
      expect(result).to.deep.equal({
        isDismissed: true,
        reason: null,
        claimText: null,
        claimFingerprint: null,
        decidedAt: '2026-10-29T12:00:00Z',
      });
    });

    [[], null, { is_dismissed: true }].forEach((data) => {
      it(`throws when the write returns no row (${JSON.stringify(data)})`, async () => {
        const rpc = sinon.stub().resolves({ data, error: null });
        await expect(setClaimDismissalState({ ...base, postgrestClient: { rpc } }))
          .to.be.rejectedWith('the write returned no row');
      });
    });

    it('requires a PostgREST client', async () => {
      await expect(setClaimDismissalState({ ...base, postgrestClient: {} }))
        .to.be.rejectedWith('PostgREST client is required');
    });

    it('requires reportId and claimKey', async () => {
      await expect(setClaimDismissalState({ ...base, reportId: '', postgrestClient: { rpc: sinon.stub() } }))
        .to.be.rejectedWith('reportId and claimKey are required');
    });

    it('requires isDismissed to be a boolean', async () => {
      await expect(setClaimDismissalState({ ...base, isDismissed: 'yes', postgrestClient: { rpc: sinon.stub() } }))
        .to.be.rejectedWith('isDismissed must be a boolean');
    });

    it('requires decidedAt', async () => {
      await expect(setClaimDismissalState({ ...base, decidedAt: '', postgrestClient: { rpc: sinon.stub() } }))
        .to.be.rejectedWith('decidedAt is required');
    });

    it('rejects an invalid reason', async () => {
      await expect(setClaimDismissalState({ ...base, reason: 'bogus', postgrestClient: { rpc: sinon.stub() } }))
        .to.be.rejectedWith('invalid reason: bogus');
    });

    it('throws when the RPC returns an error', async () => {
      const rpc = sinon.stub().resolves({ data: null, error: { message: 'db down' } });
      await expect(setClaimDismissalState({ ...base, postgrestClient: { rpc } }))
        .to.be.rejectedWith('Failed to set claim dismissal state: db down');
    });
  });

  describe('readDismissedClaimKeysForReport', () => {
    it('selects only currently-dismissed rows for the report scope', async () => {
      const rows = [{
        claim_key: 'c-1', reason: 'inaccurate', claim_text: 'x', claim_fingerprint: 'f-1', decided_at: DECIDED_AT,
      }];
      const eq = sinon.stub();
      const select = sinon.stub().returns({ eq });
      const from = sinon.stub().returns({ select });
      // Each .eq returns a thenable on the last call; chain by returning an object with eq + then.
      const chain = { eq: undefined, then: (resolve) => resolve({ data: rows, error: null }) };
      chain.eq = sinon.stub().returns(chain);
      select.returns(chain);

      const result = await readDismissedClaimKeysForReport({
        organizationId: ORG,
        brandId: BRAND,
        siteId: SITE,
        reportId: 'r-abc123',
        postgrestClient: { from },
      });
      expect(from).to.have.been.calledOnceWith('claim_dismissal_state');
      expect(chain.eq).to.have.been.calledWith('is_dismissed', true);
      expect(result).to.deep.equal(rows);
    });

    it('requires a PostgREST client', async () => {
      await expect(readDismissedClaimKeysForReport({
        organizationId: ORG, brandId: BRAND, siteId: SITE, reportId: 'r-abc123', postgrestClient: {},
      })).to.be.rejectedWith('PostgREST client is required');
    });

    it('returns an empty list when the read returns no data', async () => {
      const client = { from: () => createChainableQuery({ data: null, error: null }) };
      const result = await readDismissedClaimKeysForReport({
        organizationId: ORG, brandId: BRAND, siteId: SITE, reportId: 'r-abc123', postgrestClient: client,
      });
      expect(result).to.deep.equal([]);
    });

    it('throws when the read returns an error', async () => {
      const client = { from: () => createChainableQuery({ data: null, error: { message: 'reader unavailable' } }) };
      await expect(readDismissedClaimKeysForReport({
        organizationId: ORG, brandId: BRAND, siteId: SITE, reportId: 'r-abc123', postgrestClient: client,
      })).to.be.rejectedWith('Failed to read claim dismissal state: reader unavailable');
    });
  });
});
