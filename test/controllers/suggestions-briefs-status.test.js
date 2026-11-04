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

import SuggestionsController, { BRIEF_STATUSES } from '../../src/controllers/suggestions.js';
import AccessControlUtil from '../../src/support/access-control-util.js';

use(sinonChai);

const SITE_ID = 'f964a7f8-5402-4b01-bd5b-1ab499bcf797';
const OTHER_SITE_ID = '0b4dcf79-fe5f-410b-b11f-641f0bf56da3';
const OPPORTUNITY_ID = 'a3f2c1e0-4b5d-4c6e-8f7a-9b0c1d2e3f40';
const SUGG_A = '7f3b1c2d-4e5f-4a6b-8c9d-0e1f2a3b4c5d';
const SUGG_B = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5e';
const SUGG_FOREIGN = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6f';
const UNKNOWN_SUGG = '3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6a';

function storedData() {
  return {
    version: '2.0.0',
    title: 'Strategy',
    verdict: 'up',
    i18n: { de: { title: 'Strategie' } },
    unknownRoot: { keep: [1, 2] },
    briefs: [
      {
        id: 'b1',
        title: 'Brief one',
        status: 'PENDING',
        i18n: { de: { title: 'Kurz eins' } },
        unknownBrief: true,
      },
      {
        id: 'b2',
        title: 'Brief two',
        status: 'DISMISSED',
        skipReason: 'TOO_RISKY',
        skipDetail: 'old detail',
      },
      { id: 'dup', title: 'Dup 1' },
      { id: 'dup', title: 'Dup 2' },
      { title: 'No id' },
    ],
  };
}

describe('SuggestionsController.patchBriefsStatus', () => {
  let sandbox;
  let accessControl;
  let suggestions;
  let opportunity;
  let foreignOpportunity;
  let dataAccess;
  let log;

  function makeSuggestion(id, opportunityId, opp, data) {
    const s = {
      id,
      status: 'NEW',
      skipReason: null,
      skipDetail: null,
      data,
      getId: () => id,
      getOpportunityId: () => opportunityId,
      getOpportunity: sandbox.stub().resolves(opp),
      getStatus: () => s.status,
      getData: () => s.data,
      setData: sandbox.stub().callsFake((d) => { s.data = d; }),
      setUpdatedBy: sandbox.stub(),
      setStatus: sandbox.stub(),
      setSkipReason: sandbox.stub(),
      setSkipDetail: sandbox.stub(),
      save: sandbox.stub().callsFake(async () => s),
    };
    return s;
  }

  function controller() {
    return SuggestionsController({ dataAccess }, {}, {});
  }

  function request(data, params = {}) {
    return {
      params: { siteId: SITE_ID, opportunityId: OPPORTUNITY_ID, ...params },
      data,
      attributes: { authInfo: { profile: { email: 'user@test.com' } } },
      log,
    };
  }

  async function call(data, params) {
    const response = await controller().patchBriefsStatus(request(data, params));
    const body = response.status === 207 ? await response.json() : null;
    return { status: response.status, body };
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    log = { info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub() };
    accessControl = {
      hasAccess: sandbox.stub().resolves(true),
      hasAdminAccess: sandbox.stub().returns(false),
      hasS2SCapability: sandbox.stub().resolves({ allowed: false, reason: 'not-s2s' }),
    };
    sandbox.stub(AccessControlUtil, 'fromContext').returns(accessControl);
    opportunity = { getId: () => OPPORTUNITY_ID, getSiteId: () => SITE_ID };
    foreignOpportunity = { getId: () => OPPORTUNITY_ID, getSiteId: () => OTHER_SITE_ID };
    suggestions = {
      [SUGG_A]: makeSuggestion(SUGG_A, OPPORTUNITY_ID, opportunity, storedData()),
      [SUGG_B]: makeSuggestion(SUGG_B, OPPORTUNITY_ID, opportunity, storedData()),
      [SUGG_FOREIGN]: makeSuggestion(
        SUGG_FOREIGN,
        OPPORTUNITY_ID,
        foreignOpportunity,
        storedData(),
      ),
    };
    dataAccess = {
      Opportunity: {},
      Site: { findById: sandbox.stub().resolves({ getId: () => SITE_ID }) },
      Suggestion: { findById: sandbox.stub().callsFake(async (id) => suggestions[id] ?? null) },
    };
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('exposes the brief status vocabulary', () => {
    expect(Object.values(BRIEF_STATUSES)).to.deep.equal(['PENDING', 'IN_PROGRESS', 'DONE', 'DISMISSED']);
  });

  describe('top-level validation and access', () => {
    it('rejects an invalid siteId', async () => {
      expect((await call([], { siteId: 'nope' })).status).to.equal(400);
    });

    it('rejects an invalid opportunityId', async () => {
      expect((await call([], { opportunityId: 'nope' })).status).to.equal(400);
    });

    it('returns 404 when the site does not exist', async () => {
      dataAccess.Site.findById.resolves(null);
      expect((await call([{}])).status).to.equal(404);
    });

    it('returns 403 without site access and touches no suggestion', async () => {
      accessControl.hasAccess.resolves(false);
      expect((await call([{ suggestionId: SUGG_A, briefId: 'b1', status: 'DONE' }])).status).to.equal(403);
      expect(dataAccess.Suggestion.findById).to.not.have.been.called;
    });

    it('rejects a missing, non-array or empty body', async () => {
      expect((await call(undefined)).status).to.equal(400);
      expect((await call({ suggestionId: SUGG_A })).status).to.equal(400);
      expect((await call([])).status).to.equal(400);
    });
  });

  it('dismisses a brief with V1-parity skip fields and preserves everything else', async () => {
    const before = storedData();
    const { status, body } = await call([{
      suggestionId: SUGG_A, briefId: 'b1', status: 'DISMISSED', skipReason: 'OTHER', skipDetail: 'Covered elsewhere',
    }]);

    expect(status).to.equal(207);
    expect(body).to.deep.equal({
      suggestions: [{
        index: 0,
        suggestionId: SUGG_A,
        briefId: 'b1',
        statusCode: 200,
        brief: {
          id: 'b1', status: 'DISMISSED', skipReason: 'OTHER', skipDetail: 'Covered elsewhere',
        },
      }],
      metadata: { total: 1, success: 1, failed: 0 },
    });

    const s = suggestions[SUGG_A];
    expect(s.save).to.have.been.calledOnce;
    expect(s.setUpdatedBy).to.have.been.calledWith('user@test.com');
    expect(s.setStatus).to.not.have.been.called;
    expect(s.setSkipReason).to.not.have.been.called;
    expect(s.setSkipDetail).to.not.have.been.called;

    const expected = storedData();
    expected.briefs[0] = {
      ...before.briefs[0], status: 'DISMISSED', skipReason: 'OTHER', skipDetail: 'Covered elsewhere',
    };
    expect(s.data).to.deep.equal(expected);
  });

  it('does not mutate the object returned by getData (deep copy)', async () => {
    const original = suggestions[SUGG_A].data;
    await call([{ suggestionId: SUGG_A, briefId: 'b1', status: 'DONE' }]);
    expect(original).to.deep.equal(storedData());
    expect(suggestions[SUGG_A].data).to.not.equal(original);
  });

  it('removes skip fields when a dismissed brief is restored', async () => {
    const { body } = await call([{ suggestionId: SUGG_A, briefId: 'b2', status: 'PENDING' }]);
    expect(body.suggestions[0].brief).to.deep.equal({ id: 'b2', status: 'PENDING' });
    expect(suggestions[SUGG_A].data.briefs[1]).to.deep.equal({ id: 'b2', title: 'Brief two', status: 'PENDING' });
  });

  it('dismissing without skip fields clears previously stored ones', async () => {
    const { body } = await call([{ suggestionId: SUGG_A, briefId: 'b2', status: 'DISMISSED' }]);
    expect(body.suggestions[0].brief).to.deep.equal({ id: 'b2', status: 'DISMISSED' });
    expect(suggestions[SUGG_A].data.briefs[1]).to.not.have.any.keys('skipReason', 'skipDetail');
  });

  it('groups items per suggestion, saving each suggestion once', async () => {
    const { body } = await call([
      { suggestionId: SUGG_A, briefId: 'b1', status: 'IN_PROGRESS' },
      { suggestionId: SUGG_B, briefId: 'b1', status: 'DONE' },
      { suggestionId: SUGG_A, briefId: 'b2', status: 'DONE' },
    ]);
    expect(body.metadata).to.deep.equal({ total: 3, success: 3, failed: 0 });
    expect(body.suggestions.map((r) => r.index)).to.deep.equal([0, 1, 2]);
    expect(suggestions[SUGG_A].save).to.have.been.calledOnce;
    expect(suggestions[SUGG_B].save).to.have.been.calledOnce;
    expect(suggestions[SUGG_A].data.briefs.map((b) => b.status))
      .to.deep.equal(['IN_PROGRESS', 'DONE', undefined, undefined, undefined]);
    expect(suggestions[SUGG_B].data.briefs[0].status).to.equal('DONE');
  });

  it('does not save a suggestion when any of its items fails; other suggestions proceed', async () => {
    const { body } = await call([
      { suggestionId: SUGG_A, briefId: 'b1', status: 'DONE' },
      { suggestionId: SUGG_A, briefId: 'missing', status: 'DONE' },
      { suggestionId: SUGG_B, briefId: 'b1', status: 'DONE' },
    ]);
    expect(body.suggestions.map((r) => [r.index, r.statusCode]))
      .to.deep.equal([[0, 424], [1, 404], [2, 200]]);
    expect(body.suggestions[1].message).to.equal('Brief not found');
    expect(body.metadata).to.deep.equal({ total: 3, success: 1, failed: 2 });
    expect(suggestions[SUGG_A].save).to.not.have.been.called;
    expect(suggestions[SUGG_A].setData).to.not.have.been.called;
    expect(suggestions[SUGG_B].save).to.have.been.calledOnce;
  });

  it('returns 409 for a brief id that is duplicated on the stored suggestion', async () => {
    const { body } = await call([{ suggestionId: SUGG_A, briefId: 'dup', status: 'DONE' }]);
    expect(body.suggestions[0]).to.include({ statusCode: 409 });
    expect(suggestions[SUGG_A].save).to.not.have.been.called;
  });

  it('returns 404 when the stored suggestion has no briefs array or non-object data', async () => {
    suggestions[SUGG_A].data = { briefs: 'nope' };
    suggestions[SUGG_B].data = null;
    const { body } = await call([
      { suggestionId: SUGG_A, briefId: 'b1', status: 'DONE' },
      { suggestionId: SUGG_B, briefId: 'b1', status: 'DONE' },
    ]);
    expect(body.suggestions.map((r) => r.statusCode)).to.deep.equal([404, 404]);
  });

  it('skips non-object brief entries when matching and preserves them', async () => {
    suggestions[SUGG_A].data.briefs.unshift(null, 'junk');
    const { body } = await call([{ suggestionId: SUGG_A, briefId: 'b1', status: 'DONE' }]);
    expect(body.suggestions[0].statusCode).to.equal(200);
    expect(suggestions[SUGG_A].data.briefs.slice(0, 3).map((b) => b?.status ?? b))
      .to.deep.equal([null, 'junk', 'DONE']);
  });

  it('never falls back to an ordinal when briefId is missing', async () => {
    const { body } = await call([
      { suggestionId: SUGG_A, briefId: '', status: 'DONE' },
      { suggestionId: SUGG_A, briefId: '4', status: 'DONE' },
    ]);
    expect(body.suggestions[0]).to.deep.include({ statusCode: 400, briefId: null, message: 'briefId is required' });
    expect(body.suggestions[1]).to.deep.include({ statusCode: 404, message: 'Brief not found' });
    expect(suggestions[SUGG_A].save).to.not.have.been.called;
  });

  it('reports a non-string briefId as a type error', async () => {
    const { body } = await call([
      { suggestionId: SUGG_A, briefId: 7, status: 'DONE' },
      { suggestionId: SUGG_B, briefId: { id: 'b1' }, status: 'DONE' },
      { suggestionId: SUGG_B, status: 'DONE' },
    ]);
    expect(body.suggestions.map((r) => [r.statusCode, r.message])).to.deep.equal([
      [400, 'briefId must be a non-empty string'],
      [400, 'briefId must be a non-empty string'],
      [400, 'briefId is required'],
    ]);
  });

  it('skips the lookup for a suggestion whose items all failed validation', async () => {
    const { body } = await call([
      { suggestionId: SUGG_A, briefId: 'b1', status: 'BOGUS' },
      { suggestionId: SUGG_B, briefId: 'b1', status: 'DONE' },
    ]);
    expect(body.suggestions.map((r) => r.statusCode)).to.deep.equal([400, 200]);
    expect(dataAccess.Suggestion.findById).to.have.been.calledOnceWith(SUGG_B);
  });

  it('treats an empty skipReason and a blank skipDetail as absent on DISMISSED', async () => {
    const { body } = await call([{
      suggestionId: SUGG_A, briefId: 'b2', status: 'DISMISSED', skipReason: '', skipDetail: '  ',
    }]);
    expect(body.suggestions[0].brief).to.deep.equal({ id: 'b2', status: 'DISMISSED' });
    expect(suggestions[SUGG_A].data.briefs[1]).to.not.have.any.keys('skipReason', 'skipDetail');
  });

  it('rejects duplicate suggestionId+briefId entries in one request', async () => {
    const { body } = await call([
      { suggestionId: SUGG_A, briefId: 'b1', status: 'DONE' },
      { suggestionId: SUGG_A, briefId: 'b1', status: 'PENDING' },
      { suggestionId: SUGG_B, briefId: 'b1', status: 'DONE' },
    ]);
    expect(body.suggestions.map((r) => r.statusCode)).to.deep.equal([400, 400, 200]);
    expect(body.suggestions[0].message).to.match(/Duplicate/);
    expect(suggestions[SUGG_A].save).to.not.have.been.called;
  });

  it('validates per-item fields', async () => {
    const { body } = await call([
      'not-an-object',
      { suggestionId: SUGG_A, briefId: 'b1' },
      { suggestionId: SUGG_B, briefId: 'b1', status: 'SKIPPED' },
    ]);
    expect(body.suggestions[0]).to.deep.equal({
      index: 0, suggestionId: null, briefId: null, statusCode: 400, message: 'suggestionId is required',
    });
    expect(body.suggestions[1]).to.include({ statusCode: 400, message: 'status is required' });
    expect(body.suggestions[2]).to.include({ statusCode: 400 });
    expect(body.suggestions[2].message).to.match(/Invalid status/);
  });

  describe('skip-field validation', () => {
    const cases = [
      [{ status: 'DONE', skipReason: 'OTHER' }, /only be provided when status is DISMISSED/],
      [{ status: 'PENDING', skipDetail: 'x' }, /only be provided when status is DISMISSED/],
      [{ status: 'DISMISSED', skipReason: 'BOGUS' }, /Invalid skipReason/],
      [{ status: 'DISMISSED', skipReason: '  ' }, /Invalid skipReason/],
      [{ status: 'DONE', skipReason: '' }, /only be provided when status is DISMISSED/],
      [{ status: 'PENDING', skipDetail: '' }, /only be provided when status is DISMISSED/],
      [{ status: 'DISMISSED', skipDetail: 42 }, /skipDetail must be a string/],
      [{ status: 'DISMISSED', skipDetail: 'x'.repeat(501) }, /at most 500/],
    ];
    cases.forEach(([fields, pattern]) => {
      it(`rejects ${JSON.stringify(fields).slice(0, 60)}`, async () => {
        const { body } = await call([{ suggestionId: SUGG_A, briefId: 'b1', ...fields }]);
        expect(body.suggestions[0].statusCode).to.equal(400);
        expect(body.suggestions[0].message).to.match(pattern);
        expect(suggestions[SUGG_A].save).to.not.have.been.called;
      });
    });

    it('rejects executable content in skipDetail (VULN-37518)', async () => {
      const { body } = await call([{
        suggestionId: SUGG_A, briefId: 'b1', status: 'DISMISSED', skipDetail: '<script>alert(1)</script>',
      }]);
      expect(body.suggestions[0].statusCode).to.equal(400);
      expect(log.warn).to.have.been.calledWithMatch(/suggestion-content-rejected.* brief: "b1", reason/);
      expect(suggestions[SUGG_A].save).to.not.have.been.called;
    });

    it('accepts an unchanged stored skipDetail that trips the denylist (previousData exemption)', async () => {
      const legacy = '<script>alert(1)</script>';
      suggestions[SUGG_A].data.briefs[1].skipDetail = legacy;
      const { body } = await call([{
        suggestionId: SUGG_A, briefId: 'b2', status: 'DISMISSED', skipReason: 'TOO_RISKY', skipDetail: legacy,
      }]);
      expect(body.suggestions[0].statusCode).to.equal(200);
      expect(suggestions[SUGG_A].save).to.have.been.calledOnce;
    });

    it('reports 413 once the batch exceeds the shared content-scan budget', async () => {
      const ids = Array.from({ length: 101 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
      ids.forEach((id) => {
        suggestions[id] = makeSuggestion(id, OPPORTUNITY_ID, opportunity, {
          briefs: Array.from({ length: 100 }, (_, j) => ({ id: `b${j}` })),
        });
      });
      const detail = 'x'.repeat(500);
      const items = ids.flatMap((suggestionId) => Array.from({ length: 100 }, (_, j) => ({
        suggestionId, briefId: `b${j}`, status: 'DISMISSED', skipDetail: detail,
      })));
      const { body } = await call(items);
      const rejected = body.suggestions.filter((r) => r.statusCode === 413);
      expect(rejected).to.not.be.empty;
      expect(rejected[0].message).to.match(/too large to validate/);
      const blocked = rejected[0].suggestionId;
      expect(suggestions[blocked].save).to.not.have.been.called;
      expect(body.suggestions.filter((r) => r.suggestionId === blocked).map((r) => r.statusCode))
        .to.not.include(200);
    });
  });

  describe('ownership', () => {
    it('returns 404 for an unknown suggestion', async () => {
      const { body } = await call([{ suggestionId: UNKNOWN_SUGG, briefId: 'b1', status: 'DONE' }]);
      expect(body.suggestions[0]).to.include({ statusCode: 404, message: 'Suggestion not found' });
    });

    it('rejects a non-UUID suggestionId with 400 without a lookup', async () => {
      const { body } = await call([
        { suggestionId: 'nope', briefId: 'b1', status: 'DONE' },
        { suggestionId: 42, briefId: 'b1', status: 'DONE' },
        { suggestionId: SUGG_B, briefId: 'b1', status: 'DONE' },
      ]);
      expect(body.suggestions[0]).to.deep.equal({
        index: 0, suggestionId: 'nope', briefId: 'b1', statusCode: 400, message: 'suggestionId must be a valid UUID',
      });
      expect(body.suggestions[1]).to.include({ statusCode: 400, message: 'suggestionId must be a valid UUID' });
      expect(body.suggestions[2].statusCode).to.equal(200);
      expect(dataAccess.Suggestion.findById).to.have.been.calledOnceWith(SUGG_B);
    });

    it('returns 404 when the suggestion belongs to another opportunity', async () => {
      suggestions[SUGG_A] = makeSuggestion(SUGG_A, 'other-opp', opportunity, storedData());
      const { body } = await call([{ suggestionId: SUGG_A, briefId: 'b1', status: 'DONE' }]);
      expect(body.suggestions[0].statusCode).to.equal(404);
      expect(suggestions[SUGG_A].save).to.not.have.been.called;
    });

    it('returns 404 when the opportunity belongs to another site', async () => {
      const { body } = await call([{ suggestionId: SUGG_FOREIGN, briefId: 'b1', status: 'DONE' }]);
      expect(body.suggestions[0].statusCode).to.equal(404);
      expect(suggestions[SUGG_FOREIGN].save).to.not.have.been.called;
    });

    it('returns 404 when the opportunity is missing', async () => {
      suggestions[SUGG_A].getOpportunity.resolves(null);
      const { body } = await call([{ suggestionId: SUGG_A, briefId: 'b1', status: 'DONE' }]);
      expect(body.suggestions[0].statusCode).to.equal(404);
    });
  });

  describe('save failures', () => {
    it('reports 400 for a validation error from save', async () => {
      const err = new Error('bad data');
      err.name = 'ValidationError';
      suggestions[SUGG_A].save.rejects(err);
      const { body } = await call([{ suggestionId: SUGG_A, briefId: 'b1', status: 'DONE' }]);
      expect(body.suggestions[0]).to.include({ statusCode: 400, message: 'bad data' });
      expect(log.error).to.not.have.been.called;
    });

    it('reports 500 and logs an unexpected error', async () => {
      suggestions[SUGG_A].save.rejects(new Error('boom'));
      const { body } = await call([
        { suggestionId: SUGG_A, briefId: 'b1', status: 'DONE' },
        { suggestionId: SUGG_A, briefId: 'b2', status: 'DONE' },
      ]);
      expect(body.suggestions.map((r) => r.statusCode)).to.deep.equal([500, 500]);
      expect(body.metadata.failed).to.equal(2);
      expect(log.error).to.have.been.calledWithMatch(
        new RegExp(`\\[patchBriefsStatus\\] unexpected error for siteId=${SITE_ID} opportunityId=${OPPORTUNITY_ID} suggestionId=${SUGG_A}: boom`),
        sinon.match.instanceOf(Error),
      );
    });

    it('reports 500 when the suggestion lookup fails, without saving', async () => {
      dataAccess.Suggestion.findById.rejects(new Error('db down'));
      const { body } = await call([{ suggestionId: SUGG_A, briefId: 'b1', status: 'DONE' }]);
      expect(body.suggestions[0]).to.include({ statusCode: 500, message: 'Failed to update briefs' });
      expect(log.error).to.have.been.calledWithMatch(/db down/);
    });

    it('reports 500 when the opportunity lookup fails, without saving', async () => {
      suggestions[SUGG_A].getOpportunity.rejects(new Error('opp down'));
      const { body } = await call([{ suggestionId: SUGG_A, briefId: 'b1', status: 'DONE' }]);
      expect(body.suggestions[0].statusCode).to.equal(500);
      expect(suggestions[SUGG_A].save).to.not.have.been.called;
    });
  });
});
