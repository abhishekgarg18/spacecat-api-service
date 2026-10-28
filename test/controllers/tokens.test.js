/*
 * Copyright 2025 Adobe. All rights reserved.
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
import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';
import { getTokenGrantConfigByOpportunity } from '@adobe-aem-sites/spacecat-shared-utils';

import TokensController from '../../src/controllers/tokens.js';
import AccessControlUtil from '../../src/support/access-control-util.js';

use(chaiAsPromised);
use(sinonChai);

describe('Tokens Controller', () => {
  const sandbox = sinon.createSandbox();
  const siteId = '123e4567-e89b-12d3-a456-426614174000';
  const tokenId = '223e4567-e89b-12d3-a456-426614174001';

  const mockSite = {
    getId: () => siteId,
    getOrganizationId: () => 'org-123',
  };

  const mockToken = {
    getId: () => tokenId,
    getSiteId: () => siteId,
    getTokenType: () => 'monthly_suggestion_cwv',
    getCycle: () => '2025-03',
    getTotal: () => 100,
    getUsed: () => 25,
    getRemaining: () => 75,
    getCreatedAt: () => '2025-03-01T00:00:00Z',
    getUpdatedAt: () => '2025-03-10T00:00:00Z',
  };

  let mockDataAccess;
  let mockAccessControlUtil;
  let tokensController;

  beforeEach(() => {
    sandbox.restore();

    mockDataAccess = {
      Site: {
        findById: sandbox.stub().resolves(mockSite),
      },
      Token: {
        allBySiteId: sandbox.stub(),
        findBySiteIdAndTokenType: sandbox.stub().resolves(mockToken),
      },
    };

    mockAccessControlUtil = {
      hasAccess: sandbox.stub().resolves(true),
      hasAdminAccess: sandbox.stub().returns(true),
    };

    sandbox.stub(AccessControlUtil, 'fromContext').returns(mockAccessControlUtil);

    tokensController = TokensController({
      dataAccess: mockDataAccess,
      attributes: {
        authInfo: new AuthInfo()
          .withType('jwt')
          .withProfile({ is_admin: true })
          .withAuthenticated(true),
      },
    });
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('TokensController constructor', () => {
    it('should throw error when context is not provided', () => {
      expect(() => TokensController()).to.throw('Context required');
    });

    it('should throw error when context is null', () => {
      expect(() => TokensController(null)).to.throw('Context required');
    });

    it('should throw error when context is empty object', () => {
      expect(() => TokensController({})).to.throw('Context required');
    });

    it('should throw error when dataAccess is not provided', () => {
      expect(() => TokensController({ someOtherProp: 'value' })).to.throw('Data access required');
    });

    it('should throw error when dataAccess is null', () => {
      expect(() => TokensController({ dataAccess: null })).to.throw('Data access required');
    });

    it('should throw error when dataAccess is empty object', () => {
      expect(() => TokensController({ dataAccess: {} })).to.throw('Data access required');
    });
  });

  describe('getAll', () => {
    const mockToken2 = {
      getId: () => '323e4567-e89b-12d3-a456-426614174002',
      getSiteId: () => siteId,
      getTokenType: () => 'monthly_suggestion_lcp',
      getCycle: () => '2025-02',
      getTotal: () => 50,
      getUsed: () => 10,
      getRemaining: () => 40,
      getCreatedAt: () => '2025-03-01T00:00:00Z',
      getUpdatedAt: () => '2025-03-10T00:00:00Z',
    };

    beforeEach(() => {
      mockDataAccess.Token.allBySiteId.resolves({ data: [mockToken, mockToken2], cursor: null });
    });

    it('passes only base options to allBySiteId when no filters are applied', async () => {
      const context = {
        params: { siteId },
        data: { limit: 10 },
        log: { error: sinon.stub() },
      };

      const result = await tokensController.getAll(context);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body.tokens).to.have.lengthOf(2);
      expect(body.pagination).to.deep.equal({ limit: 10, cursor: null, hasMore: false });
      expect(mockDataAccess.Token.allBySiteId).to.have.been.calledWith(
        siteId,
        { limit: 10, cursor: undefined, returnCursor: true },
      );
    });

    it('passes tokenTypes to allBySiteId when provided as comma-separated string', async () => {
      const context = {
        params: { siteId },
        data: { tokenTypes: 'monthly_suggestion_cwv,monthly_suggestion_lcp' },
        log: { error: sinon.stub() },
      };

      await tokensController.getAll(context);

      expect(mockDataAccess.Token.allBySiteId).to.have.been.calledWith(
        siteId,
        sinon.match({ tokenTypes: ['monthly_suggestion_cwv', 'monthly_suggestion_lcp'] }),
      );
    });

    it('passes tokenTypes to allBySiteId when provided as an array', async () => {
      const context = {
        params: { siteId },
        data: { tokenTypes: ['monthly_suggestion_cwv', 'monthly_suggestion_lcp'] },
        log: { error: sinon.stub() },
      };

      await tokensController.getAll(context);

      expect(mockDataAccess.Token.allBySiteId).to.have.been.calledWith(
        siteId,
        sinon.match({ tokenTypes: ['monthly_suggestion_cwv', 'monthly_suggestion_lcp'] }),
      );
    });

    it('passes cycle to allBySiteId when provided', async () => {
      const context = {
        params: { siteId },
        data: { cycle: '2025-02' },
        log: { error: sinon.stub() },
      };

      await tokensController.getAll(context);

      expect(mockDataAccess.Token.allBySiteId).to.have.been.calledWith(
        siteId,
        sinon.match({ cycle: '2025-02' }),
      );
    });

    it('passes both tokenTypes and cycle to allBySiteId when provided together', async () => {
      const context = {
        params: { siteId },
        data: { tokenTypes: 'monthly_suggestion_lcp', cycle: '2025-03' },
        log: { error: sinon.stub() },
      };

      await tokensController.getAll(context);

      expect(mockDataAccess.Token.allBySiteId).to.have.been.calledWith(
        siteId,
        sinon.match({ tokenTypes: ['monthly_suggestion_lcp'], cycle: '2025-03' }),
      );
    });

    it('forwards cursor to allBySiteId and returns it in pagination', async () => {
      mockDataAccess.Token.allBySiteId.resolves({ data: [mockToken], cursor: 'next-page-token' });

      const context = {
        params: { siteId },
        data: { limit: 1, cursor: 'some-cursor' },
        log: { error: sinon.stub() },
      };

      const result = await tokensController.getAll(context);

      const body = await result.json();
      expect(body.pagination).to.deep.equal({ limit: 1, cursor: 'next-page-token', hasMore: true });
      expect(mockDataAccess.Token.allBySiteId).to.have.been.calledWith(
        siteId,
        sinon.match({ limit: 1, cursor: 'some-cursor', returnCursor: true }),
      );
    });

    it('returns empty tokens array when no tokens exist for the site', async () => {
      mockDataAccess.Token.allBySiteId.resolves({ data: [], cursor: null });

      const result = await tokensController.getAll({
        params: { siteId },
        data: {},
        log: { error: sinon.stub() },
      });

      const body = await result.json();
      expect(body.tokens).to.deep.equal([]);
      expect(body.pagination.hasMore).to.be.false;
    });

    it('caps limit at MAX_LIMIT (500)', async () => {
      const context = {
        params: { siteId },
        data: { limit: 9999 },
        log: { error: sinon.stub() },
      };

      await tokensController.getAll(context);

      expect(mockDataAccess.Token.allBySiteId).to.have.been.calledWith(
        siteId,
        { limit: 500, cursor: undefined, returnCursor: true },
      );
    });

    it('returns 400 for invalid site ID', async () => {
      const result = await tokensController.getAll({
        params: { siteId: 'invalid' },
        data: {},
      });
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('Site ID required');
    });

    it('returns 400 for non-integer limit', async () => {
      const result = await tokensController.getAll({
        params: { siteId },
        data: { limit: 'abc' },
      });
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('Limit must be a positive integer');
    });

    it('returns 400 for limit less than 1', async () => {
      const result = await tokensController.getAll({
        params: { siteId },
        data: { limit: 0 },
      });
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('Limit must be a positive integer');
    });

    it('returns 404 when site does not exist', async () => {
      mockDataAccess.Site.findById.resolves(null);

      const result = await tokensController.getAll({
        params: { siteId },
        data: {},
        log: { error: sinon.stub() },
      });

      expect(result.status).to.equal(404);
      expect((await result.json()).message).to.equal('Site not found');
    });

    it('returns 403 when user lacks access', async () => {
      mockAccessControlUtil.hasAccess.resolves(false);

      const result = await tokensController.getAll({
        params: { siteId },
        data: {},
        log: { error: sinon.stub() },
      });

      expect(result.status).to.equal(403);
      expect((await result.json()).message).to.equal('Access denied to this site');
    });

    it('uses default limit when context.data is not provided', async () => {
      const context = {
        params: { siteId },
        log: { error: sinon.stub() },
      };

      const result = await tokensController.getAll(context);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body.pagination.limit).to.equal(100);
      expect(mockDataAccess.Token.allBySiteId).to.have.been.calledWith(
        siteId,
        { limit: 100, cursor: undefined, returnCursor: true },
      );
    });

    it('handles results without data property gracefully', async () => {
      mockDataAccess.Token.allBySiteId.resolves({ cursor: null });

      const context = {
        params: { siteId },
        data: {},
        log: { error: sinon.stub() },
      };

      const result = await tokensController.getAll(context);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body.tokens).to.deep.equal([]);
    });

    it('returns 500 on database failure', async () => {
      mockDataAccess.Token.allBySiteId.rejects(new Error('DB down'));

      const context = {
        params: { siteId },
        data: {},
        log: { error: sinon.stub() },
      };

      const result = await tokensController.getAll(context);

      expect(result.status).to.equal(500);
      expect((await result.json()).message).to.equal('DB down');
      expect(context.log.error).to.have.been.calledWith(
        `Error getting tokens for site ${siteId}: DB down`,
      );
    });
  });

  describe('getByTokenType', () => {
    describe('opportunity summary', () => {
      const opportunityId = '323e4567-e89b-12d3-a456-426614174002';
      let context;
      let opportunityType;
      let opportunitySiteId;
      let current;
      let ledger;
      let grantedSuggestions;
      let summaryToken;
      let fixes;

      const suggestion = (id, status = 'NEW', data = {}) => ({
        getId: () => id,
        getStatus: () => status,
        getData: () => data,
        getRank: () => 1,
        getOpportunityId: () => opportunityId,
      });
      const grant = (id, groupId) => ({
        getSuggestionId: () => id,
        getGrantId: () => groupId,
      });

      beforeEach(() => {
        opportunityType = 'cwv';
        opportunitySiteId = siteId;
        current = [suggestion('current')];
        ledger = [];
        grantedSuggestions = [];
        fixes = [];
        summaryToken = {
          ...mockToken,
          getTokenType: () => 'grant_cwv',
          getCycle: () => getTokenGrantConfigByOpportunity('cwv').currentCycle,
          getTotal: () => 3,
          getUsed: () => 3,
          getRemaining: () => 0,
        };
        mockDataAccess.Token.findBySiteIdAndTokenType.callsFake(async () => summaryToken);
        mockDataAccess.Opportunity = {
          findById: sandbox.stub().resolves({
            getId: () => opportunityId,
            getSiteId: () => opportunitySiteId,
            getType: () => opportunityType,
          }),
        };
        mockDataAccess.Suggestion = {
          allByOpportunityId: sandbox.stub().callsFake(async () => current),
          allByOpportunityIdAndStatus: sandbox.stub().callsFake(async (id, status) => (
            current.filter((s) => s.getStatus() === status)
          )),
          batchGetByKeys: sandbox.stub().callsFake(async () => ({ data: grantedSuggestions })),
        };
        mockDataAccess.SuggestionGrant = {
          splitSuggestionsByGrantStatus: sandbox.stub().resolves({ grantedIds: [] }),
          allByIndexKeys: sandbox.stub().callsFake(async () => ledger),
        };
        mockDataAccess.FixEntity = {
          allByOpportunityId: sandbox.stub().callsFake(async () => fixes),
        };
        tokensController = TokensController({ dataAccess: mockDataAccess });
        context = {
          params: { siteId, tokenType: 'grant_cwv' },
          data: { opportunityId },
          pathInfo: {
            headers: {
              'x-client-type': 'sites-optimizer-ui',
              'x-view-as-trial': 'true',
            },
          },
          log: { error: sandbox.stub() },
        };
      });

      const readSummary = async () => {
        const response = await tokensController.getByTokenType(context);
        expect(response.status).to.equal(200);
        return (await response.json()).opportunitySummary;
      };

      const completeQuota = () => {
        ledger = [grant('fixed-1', 'group-1'), grant('fixed-2', 'group-2'),
          grant('fixed-3', 'group-3')];
        grantedSuggestions = ledger.map((g) => suggestion(g.getSuggestionId(), 'FIXED'));
      };

      const cwvSuggestion = (id, status = 'NEW', issues = [
        { id: 'lcp-issue', type: 'LCP', status: 'NEW' },
        { id: 'cls-issue', type: 'CLS', status: 'NEW' },
      ]) => suggestion(id, status, { issues });
      const cwvFix = (suggestionId, patchType, status, issueId) => ({
        getStatus: () => status ?? 'DEPLOYED',
        getChangeDetails: () => ({
          suggestionId, patchType, ...(issueId && { issueId }),
        }),
      });
      const deployRawNewQuota = () => {
        completeQuota();
        grantedSuggestions = ledger.map((g) => cwvSuggestion(g.getSuggestionId()));
        current = [...grantedSuggestions, cwvSuggestion('hidden')];
        fixes = grantedSuggestions.flatMap((s) => [
          cwvFix(s.getId(), 'lcp', 'DEPLOYED'),
          cwvFix(s.getId(), 'cls', 'PUBLISHED'),
        ]);
        mockDataAccess.SuggestionGrant.splitSuggestionsByGrantStatus
          .resolves({ grantedIds: grantedSuggestions.map((s) => s.getId()) });
      };

      it('proves raw NEW CWV grants completed while hidden untouched pages remain', async () => {
        deployRawNewQuota();
        expect(await readSummary()).to.deep.equal({
          opportunityId,
          currentOptimizationCount: 1,
          availableOptimizationCount: 0,
          completedOptimizationCount: 3,
          emptyStateReason: 'monthly_quota_completed',
        });
        expect(mockDataAccess.FixEntity.allByOpportunityId).to.have.been.calledOnce;
      });

      it(
        'reports no_current_issues after all CWV issues are acted upon, including historical FIXED',
        async () => {
          deployRawNewQuota();
          current = [...grantedSuggestions, cwvSuggestion('historical', 'FIXED')];
          expect((await readSummary()).emptyStateReason).to.equal('no_current_issues');
        },
      );

      it('does not complete a partially fixed CWV page', async () => {
        deployRawNewQuota();
        fixes.pop();
        const summary = await readSummary();
        expect(summary.currentOptimizationCount).to.equal(2);
        expect(summary.availableOptimizationCount).to.equal(1);
        expect(summary.completedOptimizationCount).to.equal(2);
        expect(summary.emptyStateReason).to.equal(null);
      });

      it('requires successful issue coverage for every CWV member of a grant group', async () => {
        deployRawNewQuota();
        const extra = cwvSuggestion('same-grant');
        ledger.push(grant(extra.getId(), 'group-1'));
        grantedSuggestions.push(extra);
        current.push(extra);
        fixes.push(cwvFix(extra.getId(), 'lcp'));
        expect((await readSummary()).completedOptimizationCount).to.equal(2);
        fixes.push(cwvFix(extra.getId(), 'cls'));
        expect((await readSummary()).completedOptimizationCount).to.equal(3);
      });

      ['PENDING', 'FAILED', 'ROLLED_BACK', 'UNKNOWN'].forEach((status) => {
        it(`does not treat ${status} fix coverage as CWV completion`, async () => {
          deployRawNewQuota();
          fixes = grantedSuggestions.flatMap((s) => [
            cwvFix(s.getId(), 'lcp', status),
            cwvFix(s.getId(), 'cls', status),
          ]);
          const summary = await readSummary();
          expect(summary.completedOptimizationCount).to.equal(0);
          expect(summary.emptyStateReason).not.to.equal('monthly_quota_completed');
          expect(summary.currentOptimizationCount).to.equal(status === 'FAILED' ? 4 : 1);
        });
      });

      it('removes pending CWV issues from Current without declaring any completed groups', async () => {
        current = [cwvSuggestion('pending')];
        fixes = [cwvFix('pending', 'lcp', 'PENDING'), cwvFix('pending', 'cls', 'PENDING')];
        const summary = await readSummary();
        expect(summary.currentOptimizationCount).to.equal(0);
        expect(summary.completedOptimizationCount).to.equal(0);
        expect(summary.emptyStateReason).to.equal('no_current_issues');
      });

      it('keeps retryable FAILED issues Current but removes terminally failed issue keys', async () => {
        current = [cwvSuggestion('retryable')];
        fixes = [cwvFix('retryable', 'lcp', 'FAILED'), cwvFix('retryable', 'cls', 'FAILED')];
        expect((await readSummary()).currentOptimizationCount).to.equal(1);
        current = [suggestion('retryable', 'NEW', {
          issues: [{ type: 'LCP' }, { type: 'CLS' }],
          apply: { terminal_reason: 'attempts_exhausted' },
        })];
        expect((await readSummary()).currentOptimizationCount).to.equal(0);
        expect((await readSummary()).completedOptimizationCount).to.equal(0);
      });

      it('matches case-insensitive issueId before patchType and ignores unlinked fixes', async () => {
        current = [cwvSuggestion('issue')];
        fixes = [cwvFix('issue', 'lcp', 'DEPLOYED', 'CLS-ISSUE')];
        expect((await readSummary()).currentOptimizationCount).to.equal(1);
        fixes.push(cwvFix('issue', 'cls', 'DEPLOYED', 'LCP-ISSUE'));
        expect((await readSummary()).currentOptimizationCount).to.equal(0);
        fixes = [cwvFix(undefined, 'lcp'), cwvFix('issue', undefined)];
        expect((await readSummary()).currentOptimizationCount).to.equal(1);
      });

      it('filters CWV non-actionable issue statuses and counts partially acted pages once', async () => {
        current = [
          cwvSuggestion('terminal', 'NEW', ['FIXED', 'ERROR', 'SKIPPED', 'APPROVED']
            .map((status) => ({ type: status, status }))),
          cwvSuggestion('partially-pending', 'IN_PROGRESS'),
          cwvSuggestion('partial-error', 'ERROR'),
          cwvSuggestion('skipped-page', 'SKIPPED'),
        ];
        fixes = [cwvFix('partially-pending', 'lcp', 'PENDING')];
        expect((await readSummary()).currentOptimizationCount).to.equal(2);
      });

      it('preserves legacy CWV eligibility without issues and never infers fix coverage', async () => {
        current = [suggestion('legacy'), suggestion('legacy-progress', 'IN_PROGRESS')];
        ledger = [grant('legacy', 'group-1')];
        grantedSuggestions = [current[0]];
        fixes = [cwvFix('legacy', 'lcp'), cwvFix('legacy', 'cls')];
        const summary = await readSummary();
        expect(summary.currentOptimizationCount).to.equal(1);
        expect(summary.completedOptimizationCount).to.equal(0);
        current = [cwvSuggestion('empty', 'NEW', [])];
        expect((await readSummary()).emptyStateReason).to.equal('no_current_issues');
      });

      it('keeps an unidentifiable CWV issue untouched and cannot prove its completion', async () => {
        deployRawNewQuota();
        const unidentified = cwvSuggestion('fixed-1', 'NEW', [{ status: 'NEW' }]);
        grantedSuggestions[0] = unidentified;
        current[0] = unidentified;
        const summary = await readSummary();
        expect(summary.currentOptimizationCount).to.equal(2);
        expect(summary.completedOptimizationCount).to.equal(2);
        expect(summary.emptyStateReason).to.equal(null);
      });

      it('does not return an authoritative summary when CWV fixes cannot be loaded', async () => {
        mockDataAccess.FixEntity.allByOpportunityId.rejects(new Error('fix read failed'));
        expect((await tokensController.getByTokenType(context)).status).to.equal(500);
      });

      it('does not skip ERROR or APPROVED issues when proving full successful CWV coverage', async () => {
        deployRawNewQuota();
        grantedSuggestions[0] = cwvSuggestion('fixed-1', 'NEW', [
          { type: 'LCP', status: 'NEW' }, { type: 'CLS', status: 'APPROVED' },
        ]);
        fixes = fixes.filter((f) => !(f.getChangeDetails().suggestionId === 'fixed-1'
          && f.getChangeDetails().patchType === 'cls'));
        expect((await readSummary()).completedOptimizationCount).to.equal(2);
      });

      it(
        'uses successful issue coverage from superseded opportunities only for current-token grants',
        async () => {
          deployRawNewQuota();
          grantedSuggestions = grantedSuggestions.map((s) => ({
            ...s, getOpportunityId: () => tokenId,
          }));
          current = [cwvSuggestion('hidden')];
          mockDataAccess.FixEntity.allByOpportunityId
            .withArgs(opportunityId).resolves([])
            .withArgs(tokenId).resolves(fixes);
          expect((await readSummary()).emptyStateReason).to.equal('monthly_quota_completed');
        },
      );

      it('adds counts without leaking suggestion content or capping CWV Current at three', async () => {
        current = Array.from({ length: 5 }, (_, i) => suggestion(`c-${i}`, i ? 'NEW' : 'APPROVED'));
        mockDataAccess.SuggestionGrant.splitSuggestionsByGrantStatus
          .resolves({ grantedIds: ['c-0'] });
        expect(await readSummary()).to.deep.equal({
          opportunityId,
          currentOptimizationCount: 5,
          availableOptimizationCount: 1,
          completedOptimizationCount: 0,
          emptyStateReason: null,
        });
      });

      it('reports completed quota only from all current-token FIXED groups', async () => {
        completeQuota();
        expect(await readSummary()).to.deep.equal({
          opportunityId,
          currentOptimizationCount: 1,
          availableOptimizationCount: 0,
          completedOptimizationCount: 3,
          emptyStateReason: 'monthly_quota_completed',
        });
        expect(mockDataAccess.SuggestionGrant.allByIndexKeys)
          .to.have.been.calledWith({ tokenId });
      });

      ['NEW', 'APPROVED', 'IN_PROGRESS', 'SKIPPED', 'ERROR', 'OUTDATED',
        'REJECTED', 'PENDING_VALIDATION'].forEach((status) => {
        it(`does not treat an allocated ${status} grant as completed`, async () => {
          completeQuota();
          grantedSuggestions[0] = suggestion('fixed-1', status);
          const summary = await readSummary();
          expect(summary.completedOptimizationCount).to.equal(2);
          expect(summary.emptyStateReason).to.equal(null);
        });
      });

      it('does not count missing granted suggestions as completed', async () => {
        completeQuota();
        grantedSuggestions.pop();
        expect((await readSummary()).emptyStateReason).to.equal(null);
      });

      it('counts grant groups, requiring every member of a granted group to be FIXED', async () => {
        completeQuota();
        ledger.push(grant('extra', 'group-1'));
        grantedSuggestions.push(suggestion('extra', 'APPROVED'));
        expect((await readSummary()).completedOptimizationCount).to.equal(2);
        grantedSuggestions[3] = suggestion('extra', 'FIXED');
        expect((await readSummary()).completedOptimizationCount).to.equal(3);
      });

      it('never proves completion from used capacity without grants or historical FIXED', async () => {
        current.push(suggestion('historical', 'FIXED'));
        expect((await readSummary()).emptyStateReason).to.equal(null);
        completeQuota();
        summaryToken = { ...summaryToken, getCycle: () => '2020-01' };
        expect((await readSummary()).completedOptimizationCount).to.equal(0);
      });

      it('prioritizes no_current_issues over completed historical grants', async () => {
        completeQuota();
        current = [suggestion('historical', 'FIXED')];
        expect((await readSummary()).emptyStateReason).to.equal('no_current_issues');
      });

      it('does not claim completion with remaining capacity or accessible Current', async () => {
        completeQuota();
        summaryToken = { ...summaryToken, getRemaining: () => 1 };
        expect((await readSummary()).emptyStateReason).to.equal(null);
        summaryToken = { ...summaryToken, getRemaining: () => 0 };
        mockDataAccess.SuggestionGrant.splitSuggestionsByGrantStatus
          .resolves({ grantedIds: ['current'] });
        expect((await readSummary()).emptyStateReason).to.equal(null);
      });

      it('does not claim completion from incomplete, excess or zero-capacity allocations', async () => {
        completeQuota();
        ledger.pop();
        expect((await readSummary()).emptyStateReason).to.equal(null);
        completeQuota();
        ledger.push(grant('extra', 'extra-group'));
        grantedSuggestions.push(suggestion('extra', 'FIXED'));
        expect((await readSummary()).emptyStateReason).to.equal(null);
        ledger = [];
        summaryToken = { ...summaryToken, getTotal: () => 0, getUsed: () => 0 };
        expect((await readSummary()).emptyStateReason).to.equal(null);
      });

      it('exposes all eligible Current when actual PLG filtering is bypassed', async () => {
        context.pathInfo.headers = {};
        const summary = await readSummary();
        expect(summary.availableOptimizationCount).to.equal(1);
        expect(summary.emptyStateReason).to.equal(null);
        expect(mockDataAccess.SuggestionGrant.splitSuggestionsByGrantStatus)
          .not.to.have.been.called;
      });

      it('groups backlinks and excludes decorative alt text', async () => {
        opportunityType = 'broken-backlinks';
        context.params.tokenType = 'grant_broken_backlinks';
        current = [suggestion('a', 'NEW', { url_to: 'target' }),
          suggestion('b', 'APPROVED', { urlTo: 'target' })];
        expect((await readSummary()).currentOptimizationCount).to.equal(1);
        opportunityType = 'alt-text';
        context.params.tokenType = 'grant_alt_text';
        current = [suggestion('a', 'NEW', { recommendations: [{ isDecorative: true }] })];
        expect((await readSummary()).emptyStateReason).to.equal('no_current_issues');
      });

      ['', null, 'invalid', [opportunityId]].forEach((value) => {
        it(`rejects invalid opportunity query ${JSON.stringify(value)}`, async () => {
          context.data.opportunityId = value;
          expect((await tokensController.getByTokenType(context)).status).to.equal(400);
        });
      });

      it('rejects absent and cross-site opportunities before reading their suggestions', async () => {
        opportunitySiteId = tokenId;
        expect((await tokensController.getByTokenType(context)).status).to.equal(404);
        mockDataAccess.Opportunity.findById.resolves(null);
        expect((await tokensController.getByTokenType(context)).status).to.equal(404);
        expect(mockDataAccess.Suggestion.allByOpportunityIdAndStatus).not.to.have.been.called;
      });

      ['alt-text', 'unknown'].forEach((type) => {
        it(`validates ${type} token mapping even when the source list is empty`, async () => {
          current = [];
          opportunityType = type;
          expect((await tokensController.getByTokenType(context)).status).to.equal(400);
        });
      });

      it('checks site access before accessing opportunity data', async () => {
        mockAccessControlUtil.hasAccess.resolves(false);
        expect((await tokensController.getByTokenType(context)).status).to.equal(403);
        expect(mockDataAccess.Opportunity.findById).not.to.have.been.called;
      });

      describe('S2S consumers', () => {
        beforeEach(() => {
          mockAccessControlUtil.hasAdminAccess.returns(false);
          mockAccessControlUtil.hasS2SCapability = sandbox.stub().resolves({ allowed: true });
          context.log.info = sandbox.stub();
          tokensController = TokensController({ dataAccess: mockDataAccess, s2sConsumer: {} });
        });

        it('requires suggestion:read before reading opportunity data', async () => {
          mockAccessControlUtil.hasS2SCapability.resolves({
            allowed: false, reason: 'missing-capability', clientId: 'client', consumerId: 'consumer',
          });
          context.invocation = { id: 'request-1' };
          const response = await tokensController.getByTokenType(context);

          expect(response.status).to.equal(403);
          expect(mockAccessControlUtil.hasS2SCapability).to.have.been.calledOnceWith('suggestion:read');
          expect(mockDataAccess.Opportunity.findById).not.to.have.been.called;
          expect(context.log.info).to.have.been.calledWithMatch(
            'reason=missing-capability clientId=client consumerId=consumer requestId=request-1',
          );
        });

        it('logs placeholders when a denied consumer cannot be identified', async () => {
          mockAccessControlUtil.hasS2SCapability.resolves({ allowed: false, reason: 'not-found' });
          expect((await tokensController.getByTokenType(context)).status).to.equal(403);
          expect(context.log.info).to.have.been.calledWithMatch(
            'reason=not-found clientId=n/a consumerId=n/a requestId=unknown',
          );
        });

        it('returns the summary when suggestion:read is granted', async () => {
          expect(await readSummary()).to.have.property('opportunityId', opportunityId);
          expect(mockAccessControlUtil.hasS2SCapability).to.have.been.calledOnceWith('suggestion:read');
        });

        it('skips the capability check for admins and plain token reads', async () => {
          mockAccessControlUtil.hasAdminAccess.returns(true);
          expect(await readSummary()).to.have.property('opportunityId', opportunityId);
          mockAccessControlUtil.hasAdminAccess.returns(false);
          delete context.data;
          const response = await tokensController.getByTokenType(context);
          expect(response.status).to.equal(200);
          expect(await response.json()).to.not.have.property('opportunitySummary');
          expect(mockAccessControlUtil.hasS2SCapability).not.to.have.been.called;
        });
      });

      it('fails without a summary when grant lookup fails', async () => {
        mockDataAccess.SuggestionGrant.splitSuggestionsByGrantStatus.rejects(new Error('failed'));
        expect((await tokensController.getByTokenType(context)).status).to.equal(500);
      });
    });

    it('should return a token by type for the current cycle', async () => {
      const context = {
        params: { siteId, tokenType: 'monthly_suggestion_cwv' },
        log: { error: sinon.stub() },
      };

      const result = await tokensController.getByTokenType(context);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body).to.deep.equal({
        id: tokenId,
        siteId,
        tokenType: 'monthly_suggestion_cwv',
        cycle: '2025-03',
        total: 100,
        used: 25,
        remaining: 75,
        createdAt: '2025-03-01T00:00:00Z',
        updatedAt: '2025-03-10T00:00:00Z',
      });

      expect(mockDataAccess.Token.findBySiteIdAndTokenType)
        .to.have.been.calledWith(siteId, 'monthly_suggestion_cwv', true);
    });

    it('should return bad request for invalid site ID', async () => {
      const context = {
        params: { siteId: 'invalid', tokenType: 'monthly_suggestion_cwv' },
      };

      const result = await tokensController.getByTokenType(context);

      expect(result.status).to.equal(400);
      const body = await result.json();
      expect(body.message).to.equal('Site ID required');
    });

    it('should return bad request for missing token type', async () => {
      const context = {
        params: { siteId, tokenType: '' },
      };

      const result = await tokensController.getByTokenType(context);

      expect(result.status).to.equal(400);
      const body = await result.json();
      expect(body.message).to.equal('Token type required');
    });

    it('should return not found when site does not exist', async () => {
      mockDataAccess.Site.findById.resolves(null);

      const context = {
        params: { siteId, tokenType: 'monthly_suggestion_cwv' },
        log: { error: sinon.stub() },
      };

      const result = await tokensController.getByTokenType(context);

      expect(result.status).to.equal(404);
      const body = await result.json();
      expect(body.message).to.equal('Site not found');
    });

    it('should return forbidden when user lacks access', async () => {
      mockAccessControlUtil.hasAccess.resolves(false);

      const context = {
        params: { siteId, tokenType: 'monthly_suggestion_cwv' },
        log: { error: sinon.stub() },
      };

      const result = await tokensController.getByTokenType(context);

      expect(result.status).to.equal(403);
      const body = await result.json();
      expect(body.message).to.equal('Access denied to this site');
    });

    it('should return not found when no token exists for the current cycle', async () => {
      mockDataAccess.Token.findBySiteIdAndTokenType.resolves(null);

      const context = {
        params: { siteId, tokenType: 'monthly_suggestion_cwv' },
        log: { error: sinon.stub() },
      };

      const result = await tokensController.getByTokenType(context);

      expect(result.status).to.equal(404);
      const body = await result.json();
      expect(body.message).to.equal('Token not found for the current cycle');
    });

    it('should return internal server error on database failure', async () => {
      const dbError = new Error('RPC failed');
      mockDataAccess.Token.findBySiteIdAndTokenType.rejects(dbError);

      const context = {
        params: { siteId, tokenType: 'monthly_suggestion_cwv' },
        log: { error: sinon.stub() },
      };

      const result = await tokensController.getByTokenType(context);

      expect(result.status).to.equal(500);
      const body = await result.json();
      expect(body.message).to.equal('RPC failed');
      expect(context.log.error).to.have.been.calledWith(
        `Error getting token by type monthly_suggestion_cwv for site ${siteId}: RPC failed`,
      );
    });
  });

  describe('getGrants', () => {
    const grantId1 = '323e4567-e89b-12d3-a456-426614174002';
    const grantId2 = '423e4567-e89b-12d3-a456-426614174003';
    const suggestionId1 = '523e4567-e89b-12d3-a456-426614174004';
    const suggestionId2 = '623e4567-e89b-12d3-a456-426614174005';

    const mockGrant = (grantId, suggestionId) => ({
      getId: () => `id-${grantId}`,
      getGrantId: () => grantId,
      getSuggestionId: () => suggestionId,
      getSiteId: () => siteId,
      getTokenId: () => tokenId,
      getTokenType: () => 'grant_cwv',
      getGrantedAt: () => '2025-03-01T00:00:00Z',
    });

    beforeEach(() => {
      mockDataAccess.Token.findById = sandbox.stub().resolves(mockToken);
      mockDataAccess.SuggestionGrant = {
        allByIndexKeys: sandbox.stub().resolves([
          mockGrant(grantId1, suggestionId1),
          mockGrant(grantId2, suggestionId2),
        ]),
      };

      tokensController = TokensController({
        dataAccess: mockDataAccess,
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withProfile({ is_admin: true })
            .withAuthenticated(true),
        },
      });
    });

    it('returns grants with suggestionId for a valid token', async () => {
      const context = {
        params: { siteId, tokenId },
        log: { error: sinon.stub() },
      };

      const result = await tokensController.getGrants(context);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body).to.have.lengthOf(2);
      expect(body[0]).to.deep.equal({
        id: `id-${grantId1}`,
        grantId: grantId1,
        suggestionId: suggestionId1,
        siteId,
        tokenId,
        tokenType: 'grant_cwv',
        grantedAt: '2025-03-01T00:00:00Z',
      });
      expect(mockDataAccess.SuggestionGrant.allByIndexKeys)
        .to.have.been.calledOnceWith({ tokenId });
    });

    it('returns empty array when no grants exist', async () => {
      mockDataAccess.SuggestionGrant.allByIndexKeys.resolves([]);
      const context = {
        params: { siteId, tokenId },
        log: { error: sinon.stub() },
      };

      const result = await tokensController.getGrants(context);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body).to.deep.equal([]);
    });

    it('returns 400 for invalid site ID', async () => {
      const result = await tokensController.getGrants({
        params: { siteId: 'bad', tokenId },
      });
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('Site ID required');
    });

    it('returns 400 for invalid token ID', async () => {
      const result = await tokensController.getGrants({
        params: { siteId, tokenId: 'bad' },
      });
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('Token ID required');
    });

    it('returns 404 when site is not found', async () => {
      mockDataAccess.Site.findById.resolves(null);
      const context = {
        params: { siteId, tokenId },
        log: { error: sinon.stub() },
      };
      const result = await tokensController.getGrants(context);
      expect(result.status).to.equal(404);
      expect((await result.json()).message).to.equal('Site not found');
    });

    it('returns 403 when user lacks access', async () => {
      mockAccessControlUtil.hasAccess.resolves(false);
      const context = {
        params: { siteId, tokenId },
        log: { error: sinon.stub() },
      };
      const result = await tokensController.getGrants(context);
      expect(result.status).to.equal(403);
      expect((await result.json()).message).to.equal('Access denied to this site');
    });

    it('returns 404 when token is not found', async () => {
      mockDataAccess.Token.findById.resolves(null);
      const context = {
        params: { siteId, tokenId },
        log: { error: sinon.stub() },
      };
      const result = await tokensController.getGrants(context);
      expect(result.status).to.equal(404);
      expect((await result.json()).message).to.equal('Token not found');
    });

    it('returns 404 when token belongs to a different site', async () => {
      mockDataAccess.Token.findById.resolves({
        ...mockToken,
        getSiteId: () => 'different-site-id',
      });
      const context = {
        params: { siteId, tokenId },
        log: { error: sinon.stub() },
      };
      const result = await tokensController.getGrants(context);
      expect(result.status).to.equal(404);
      expect((await result.json()).message).to.equal('Token not found');
    });

    it('returns 500 on unexpected error', async () => {
      mockDataAccess.SuggestionGrant.allByIndexKeys.rejects(new Error('DB failure'));
      const context = {
        params: { siteId, tokenId },
        log: { error: sinon.stub() },
      };
      const result = await tokensController.getGrants(context);
      expect(result.status).to.equal(500);
      expect((await result.json()).message).to.equal('DB failure');
      expect(context.log.error).to.have.been.calledWith(
        `Error getting grants for token ${tokenId} on site ${siteId}: DB failure`,
      );
    });
  });
});
