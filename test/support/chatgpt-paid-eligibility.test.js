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

import { CHATGPT_PAID_MODEL_KEY } from '../../src/support/chatgpt-paid-eligibility.js';
import { buildPromptsPayload } from '../../src/support/elements/definitions/index.js';
import { ELEMENT_IDS } from '../../src/support/elements/element-ids.js';
import { parseCommaSeparatedEnvList, getRawPromiseToken } from '../../src/support/utils.js';
import { X_PROMISE_TOKEN_HEADER } from '../../src/utils/constants.js';
import { ElementsTransportError } from '../../src/support/elements/errors.js';
import AdminRateLimitError from '../../src/support/elements/admin-rate-limit-error.js';
import { SerenityTransportError } from '../../src/support/serenity/rest-transport.js';

use(chaiAsPromised);

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const SITE_ID = '22222222-2222-4222-8222-222222222222';
const BRAND_A = '33333333-3333-4333-8333-333333333333';
const BRAND_B = '44444444-4444-4444-8444-444444444444';
const CALL_OPTS = { timeoutMs: 10000 };

const promptRows = (count) => ({
  blocks: { data: Array.from({ length: count }, (_, i) => ({ prompt: `prompt ${i}` })) },
});
const chatgptPaidPayload = (projectIds = []) => buildPromptsPayload({
  model: CHATGPT_PAID_MODEL_KEY, projectIds,
});
const AI_MODELS_OPTS = { limit: 100, draft: false };
const aiModel = (key, promptsCount) => ({
  id: `assignment-${key}`, model: { id: `model-${key}`, key }, prompts_count: promptsCount,
});

describe('chatgpt-paid-eligibility', () => {
  describe('evaluateChatgptPaidEligibility', () => {
    let sandbox;
    let evaluateChatgptPaidEligibility;
    let isChatgptPaidEligible;
    let isPayingLlmoSite;
    let listBrandIdsForSite;
    let isSerenityActiveForBrand;
    let resolveBrandWorkspace;
    let transport;
    let createElementsTransport;
    let peTransport;
    let createSerenityTransport;
    let resolveProjects;
    let resolveSemrushImsToken;
    let context;
    let site;

    beforeEach(async () => {
      sandbox = sinon.createSandbox();
      isPayingLlmoSite = sandbox.stub().resolves(true);
      listBrandIdsForSite = sandbox.stub().resolves(new Set([BRAND_A]));
      isSerenityActiveForBrand = sandbox.stub().resolves(true);
      resolveBrandWorkspace = sandbox.stub().resolves({
        mode: 'subworkspace', workspaceId: 'ws-sub', parentWorkspaceId: 'ws-parent',
      });
      transport = { fetchElement: sandbox.stub().resolves(promptRows(0)) };
      createElementsTransport = sandbox.stub().returns(transport);
      peTransport = { listAiModels: sandbox.stub().resolves({ items: [] }) };
      createSerenityTransport = sandbox.stub().returns(peTransport);
      resolveProjects = sandbox.stub().resolves([{ id: 'proj-sub' }]);
      resolveSemrushImsToken = sandbox.stub().resolves('ims-token');

      ({ evaluateChatgptPaidEligibility } = await esmock(
        '../../src/support/chatgpt-paid-eligibility.js',
        {
          '../../src/support/prompt-suggestion-schedules.js': { isPayingLlmoSite },
          '../../src/support/brands-storage.js': { listBrandIdsForSite },
          '../../src/support/serenity/serenity-active.js': { isSerenityActiveForBrand },
          '../../src/support/serenity/workspace-resolver.js': { resolveBrandWorkspace },
          '../../src/support/serenity/resolve-projects.js': { resolveProjects },
          '../../src/support/serenity/rest-transport.js': { createSerenityTransport },
          '../../src/support/elements/elements-transport.js': { createElementsTransport },
          '../../src/support/utils.js': {
            parseCommaSeparatedEnvList, getRawPromiseToken, resolveSemrushImsToken,
          },
        },
      ));
      isChatgptPaidEligible = async (...args) => (
        await evaluateChatgptPaidEligibility(...args)
      ).include;

      context = {
        env: { ENV: 'test' },
        log: { warn: sandbox.stub(), info: sandbox.stub() },
        dataAccess: {
          services: { postgrestClient: { from: sandbox.stub() } },
          BrandSemrushProject: {
            allByBrandId: sandbox.stub().resolves([{ getSemrushProjectId: () => 'proj-1' }]),
          },
        },
      };
      site = {
        getId: () => SITE_ID,
        getOrganizationId: () => ORG_ID,
        getBaseURL: () => 'https://example.com',
      };
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('excludes ChatGPT Paid for non-paying sites without looking at brand presence', async () => {
      isPayingLlmoSite.resolves(false);
      expect(await isChatgptPaidEligible(site, context)).to.be.false;
      expect(listBrandIdsForSite.called).to.be.false;
      expect(context.log.info.calledWithMatch(
        `Excluding chatgpt_paid for site ${SITE_ID} (https://example.com): LLMO tier is not paid`,
      )).to.be.true;
    });

    it('excludes ChatGPT Paid for DRS sites not in the site list', async () => {
      isSerenityActiveForBrand.resolves(false);
      expect(await isChatgptPaidEligible(site, context)).to.be.false;
      expect(createElementsTransport.called).to.be.false;
      expect(context.log.info.calledWithMatch(new RegExp(
        `Excluding chatgpt_paid for site ${SITE_ID} \\(https://example.com\\): brand presence is not on Semrush \\(brand\\(s\\) ${BRAND_A} not on Semrush\\) and site is not in GEO_EXPERIMENT_CHATGPT_PAID_SITE_IDS`,
      ))).to.be.true;
    });

    it('excludes ChatGPT Paid for DRS sites when env is missing', async () => {
      isSerenityActiveForBrand.resolves(false);
      delete context.env;
      expect(await isChatgptPaidEligible(site, context)).to.be.false;
    });

    it('includes ChatGPT Paid for DRS sites in the site list', async () => {
      isSerenityActiveForBrand.resolves(false);
      context.env.GEO_EXPERIMENT_CHATGPT_PAID_SITE_IDS = ` other-site , ${SITE_ID}`;
      expect(await isChatgptPaidEligible(site, context)).to.be.true;
      expect(context.log.info.calledWithMatch(
        /Including chatgpt_paid for site .*: brand presence is not on Semrush .* and site is in GEO_EXPERIMENT_CHATGPT_PAID_SITE_IDS/,
      )).to.be.true;
    });

    it('excludes ChatGPT Paid for sites with no linked brand not in the site list', async () => {
      listBrandIdsForSite.resolves(new Set());
      expect(await isChatgptPaidEligible(site, context)).to.be.false;
    });

    it('includes ChatGPT Paid for sites with no linked brand in the site list', async () => {
      listBrandIdsForSite.resolves(new Set());
      context.env.GEO_EXPERIMENT_CHATGPT_PAID_SITE_IDS = SITE_ID;
      expect(await isChatgptPaidEligible(site, context)).to.be.true;
      expect(context.log.info.calledWithMatch(/Including chatgpt_paid .*\(no linked brand\)/))
        .to.be.true;
    });

    it('excludes ChatGPT Paid when the brand has no ChatGPT Paid prompts', async () => {
      expect(await isChatgptPaidEligible(site, context)).to.be.false;
      expect(listBrandIdsForSite.calledOnceWith(
        ORG_ID,
        SITE_ID,
        context.dataAccess.services.postgrestClient,
      )).to.be.true;
      expect(createElementsTransport.calledOnceWith(sinon.match({
        env: context.env,
        isS2SConsumer: true,
        maxRetries: 0,
        log: context.log,
        requestContext: sinon.match({ source: 'chatgpt-paid-eligibility' }),
      }))).to.be.true;
      expect(transport.fetchElement.calledOnceWith(
        'ws-sub',
        ELEMENT_IDS.PROMPTS,
        chatgptPaidPayload(),
        CALL_OPTS,
      )).to.be.true;
      expect(context.dataAccess.BrandSemrushProject.allByBrandId.called).to.be.false;
      expect(context.log.info.calledWithMatch(/does not track ChatGPT Paid/)).to.be.true;
    });

    it('includes ChatGPT Paid when a sub-workspace brand has ChatGPT Paid prompts', async () => {
      transport.fetchElement.resolves(promptRows(2));
      expect(await isChatgptPaidEligible(site, context)).to.be.true;
      expect(context.log.info.calledWithMatch(
        `Including chatgpt_paid for site ${SITE_ID} (https://example.com): brand presence tracks ChatGPT Paid [${BRAND_A}=elements:tracked]`,
      )).to.be.true;
    });

    it('scopes a flat-mode brand to its live, distinct Semrush projects', async () => {
      resolveBrandWorkspace.resolves({
        mode: 'flat', workspaceId: 'ws-parent', parentWorkspaceId: 'ws-parent',
      });
      context.dataAccess.BrandSemrushProject.allByBrandId.resolves([
        { getSemrushProjectId: () => 'proj-1' },
        { getSemrushProjectId: () => 'proj-1', getDeletedAt: () => null },
        { getSemrushProjectId: () => null },
        { getSemrushProjectId: () => 'proj-deleted', getDeletedAt: () => '2026-01-01T00:00:00Z' },
        { getSemrushProjectId: () => 'proj-3', getDeletedAt: () => null },
      ]);
      transport.fetchElement.resolves(promptRows(1));
      expect(await isChatgptPaidEligible(site, context)).to.be.true;
      const { allByBrandId } = context.dataAccess.BrandSemrushProject;
      expect(allByBrandId.calledOnceWith(BRAND_A)).to.be.true;
      expect(transport.fetchElement.calledOnceWith(
        'ws-parent',
        ELEMENT_IDS.PROMPTS,
        chatgptPaidPayload(['proj-1', 'proj-3']),
        CALL_OPTS,
      )).to.be.true;
    });

    it('never queries a shared workspace unscoped when the brand has no projects', async () => {
      resolveBrandWorkspace.resolves({
        mode: 'flat', workspaceId: 'ws-parent', parentWorkspaceId: 'ws-parent',
      });
      context.dataAccess.BrandSemrushProject.allByBrandId.resolves([]);
      expect(await isChatgptPaidEligible(site, context)).to.be.false;
      expect(transport.fetchElement.called).to.be.false;
      expect(resolveBrandWorkspace).to.have.been.calledWith(
        context,
        ORG_ID,
        BRAND_A,
        { allowFlat: true },
      );
    });

    it('scopes by projects when the sub-workspace is the org workspace', async () => {
      resolveBrandWorkspace.resolves({
        mode: 'subworkspace', workspaceId: 'ws-parent', parentWorkspaceId: 'ws-parent',
      });
      context.dataAccess.BrandSemrushProject.allByBrandId.resolves([
        { getSemrushProjectId: () => 'proj-1' },
      ]);
      expect(await isChatgptPaidEligible(site, context)).to.be.false;
      expect(transport.fetchElement.calledOnceWith(
        'ws-parent',
        ELEMENT_IDS.PROMPTS,
        chatgptPaidPayload(['proj-1']),
        CALL_OPTS,
      )).to.be.true;
    });

    it('throws when the Semrush lookup fails so the experiment is not created', async () => {
      transport.fetchElement.rejects(new Error('boom'));
      await expect(evaluateChatgptPaidEligibility(site, context)).to.be.rejectedWith(
        `Semrush lookup failed for brand ${BRAND_A} (Elements: boom)`,
      );
    });

    it('throws when the brand lookup itself fails', async () => {
      listBrandIdsForSite.rejects(new Error('db down'));
      await expect(evaluateChatgptPaidEligibility(site, context)).to.be.rejectedWith('db down');
    });

    it('keeps admin throttling as a failed eligibility lookup, not an untracked brand', async () => {
      transport.fetchElement.rejects(new AdminRateLimitError('60'));
      await expect(evaluateChatgptPaidEligibility(site, context)).to.be.rejectedWith(
        `Semrush lookup failed for brand ${BRAND_A} (Elements: Semrush admin-key request rate-limited (429))`,
      );
      expect(transport.fetchElement).to.have.been.calledOnce;
    });

    it('reads the Serenity flag fail-closed and throws when it cannot be read', async () => {
      isSerenityActiveForBrand.rejects(new Error('could not read the serenity flag'));
      await expect(evaluateChatgptPaidEligibility(site, context)).to.be.rejectedWith(
        'could not read the serenity flag',
      );
      expect(isSerenityActiveForBrand.calledOnceWith(
        context,
        ORG_ID,
        BRAND_A,
        context.log,
        { failClosed: true },
      )).to.be.true;
      expect(createElementsTransport.called).to.be.false;
    });

    it('throws when the workspace lookup fails for one of two brands', async () => {
      listBrandIdsForSite.resolves(new Set([BRAND_A, BRAND_B]));
      resolveBrandWorkspace.withArgs(context, ORG_ID, BRAND_B).rejects(new Error('workspace lookup failed'));
      await expect(evaluateChatgptPaidEligibility(site, context)).to.be.rejectedWith(
        'workspace lookup failed',
      );
      expect(transport.fetchElement.called).to.be.false;
    });

    it('includes ChatGPT Paid when one brand tracks it and another brand lookup fails', async () => {
      listBrandIdsForSite.resolves(new Set([BRAND_A, BRAND_B]));
      resolveBrandWorkspace.withArgs(context, ORG_ID, BRAND_B).resolves({
        mode: 'subworkspace', workspaceId: 'ws-sub-b', parentWorkspaceId: 'ws-parent',
      });
      transport.fetchElement.withArgs('ws-sub').resolves(promptRows(2));
      transport.fetchElement.withArgs('ws-sub-b').rejects(new ElementsTransportError(
        429,
        'Elements API POST https://gateway.internal/workspaces/ws-sub-b/elements/x failed: 429',
      ));
      const { include, evidence } = await evaluateChatgptPaidEligibility(site, context);
      expect(include).to.be.true;
      expect(evidence.brands[1]).to.deep.equal({
        brandId: BRAND_B,
        mode: 'subworkspace',
        workspaceId: 'ws-sub-b',
        source: null,
        tracked: false,
        lookupError: 'Elements: Upstream request failed (429)',
      });
      expect(context.log.info.calledWithMatch(
        `tracks ChatGPT Paid [${BRAND_A}=elements:tracked, ${BRAND_B}=lookup-failed]`,
      )).to.be.true;
      expect(context.log.warn.calledWithMatch(/Elements lookup failed for brand .*gateway\.internal/))
        .to.be.true;
    });

    it('throws for every failed brand when none tracks ChatGPT Paid', async () => {
      listBrandIdsForSite.resolves(new Set([BRAND_A, BRAND_B]));
      transport.fetchElement.onFirstCall().resolves(promptRows(0));
      transport.fetchElement.onSecondCall().rejects(new ElementsTransportError(
        403,
        'Elements API POST https://gateway.internal/workspaces/ws-sub/elements/x failed: 403',
      ));
      await expect(evaluateChatgptPaidEligibility(site, context)).to.be.rejectedWith(
        `Semrush lookup failed for brand ${BRAND_B} (Elements: Upstream authorization failed (403))`,
      );
    });

    it('records the evidence for a non-paying site', async () => {
      isPayingLlmoSite.resolves(false);
      const { include, evidence } = await evaluateChatgptPaidEligibility(site, context);
      expect(include).to.be.false;
      expect(evidence).to.include({ include: false, reason: 'LLMO tier is not paid' });
      expect(Date.parse(evidence.checkedAt)).to.be.a('number').and.not.NaN;
    });

    it('records the evidence for a site decided by the site list', async () => {
      listBrandIdsForSite.resolves(new Set());
      context.env.GEO_EXPERIMENT_CHATGPT_PAID_SITE_IDS = SITE_ID;
      const { evidence } = await evaluateChatgptPaidEligibility(site, context);
      expect(evidence).to.include({
        include: true,
        reason: 'brand presence is not on Semrush (no linked brand) and site is in GEO_EXPERIMENT_CHATGPT_PAID_SITE_IDS',
      });
      expect(evidence).to.not.have.property('brands');
    });

    it('records the Elements prompt count per brand', async () => {
      transport.fetchElement.resolves(promptRows(3));
      const { evidence } = await evaluateChatgptPaidEligibility(site, context);
      expect(evidence).to.deep.include({
        include: true,
        reason: 'brand presence tracks ChatGPT Paid',
        promiseToken: 'absent',
        brands: [{
          brandId: BRAND_A,
          mode: 'subworkspace',
          workspaceId: 'ws-sub',
          source: 'elements',
          tracked: true,
          projectIds: [],
          promptRowsReturned: 3,
        }],
      });
    });

    it('records a shared-workspace brand with no projects without a prompt count', async () => {
      resolveBrandWorkspace.resolves({
        mode: 'flat', workspaceId: 'ws-parent', parentWorkspaceId: 'ws-parent',
      });
      context.dataAccess.BrandSemrushProject.allByBrandId.resolves([]);
      const { evidence } = await evaluateChatgptPaidEligibility(site, context);
      expect(evidence.brands).to.deep.equal([{
        brandId: BRAND_A,
        mode: 'flat',
        workspaceId: 'ws-parent',
        source: 'elements',
        tracked: false,
        projectIds: [],
        promptRowsReturned: null,
      }]);
    });

    it('treats a Serenity-flagged brand without a workspace as DRS and uses the site list', async () => {
      resolveBrandWorkspace.resolves({ mode: 'flat', workspaceId: null });
      expect(await isChatgptPaidEligible(site, context)).to.be.false;
      expect(createElementsTransport.called).to.be.false;
      expect(transport.fetchElement.called).to.be.false;
    });

    it('uses the site list when one brand is on DRS and another is on Semrush', async () => {
      listBrandIdsForSite.resolves(new Set([BRAND_A, BRAND_B]));
      isSerenityActiveForBrand.callsFake(async (_ctx, _org, brandId) => brandId === BRAND_B);
      context.env.GEO_EXPERIMENT_CHATGPT_PAID_SITE_IDS = SITE_ID;
      expect(await isChatgptPaidEligible(site, context)).to.be.true;
      expect(resolveBrandWorkspace.calledOnceWith(context, ORG_ID, BRAND_B)).to.be.true;
      expect(transport.fetchElement.called).to.be.false;
    });

    it('excludes when every brand is on Semrush and none tracks the model', async () => {
      listBrandIdsForSite.resolves(new Set([BRAND_A, BRAND_B]));
      expect(await isChatgptPaidEligible(site, context)).to.be.false;
      expect(context.log.info.calledWithMatch(
        `does not track ChatGPT Paid [${BRAND_A}=elements:not-tracked, ${BRAND_B}=elements:not-tracked]`,
      )).to.be.true;
      expect(transport.fetchElement.calledTwice).to.be.true;
      expect(createElementsTransport.calledOnce).to.be.true;
      expect(resolveSemrushImsToken.called).to.be.false;
      expect(createSerenityTransport.called).to.be.false;
    });

    describe('with x-promise-token', () => {
      beforeEach(() => {
        context.pathInfo = { headers: { [X_PROMISE_TOKEN_HEADER]: 'promise-token' } };
      });

      it('includes ChatGPT Paid when the published ai_models have ChatGPT Paid prompts', async () => {
        peTransport.listAiModels.resolves({
          items: [aiModel('search-gpt', 10), aiModel(CHATGPT_PAID_MODEL_KEY, 3)],
        });
        expect(await isChatgptPaidEligible(site, context)).to.be.true;
        expect(resolveSemrushImsToken.calledOnceWith(
          context,
          context.log,
          'chatgpt-paid-eligibility',
        )).to.be.true;
        expect(createSerenityTransport.calledOnceWith({ env: context.env, imsToken: 'ims-token' }))
          .to.be.true;
        expect(resolveProjects.calledOnceWith(peTransport, 'ws-sub')).to.be.true;
        expect(peTransport.listAiModels.calledOnceWith('ws-sub', 'proj-sub', AI_MODELS_OPTS))
          .to.be.true;
        expect(createElementsTransport.called).to.be.false;
        expect(context.log.info.calledWithMatch(
          `tracks ChatGPT Paid [${BRAND_A}=project-engine:tracked]`,
        )).to.be.true;
      });

      it('excludes ChatGPT Paid when the model has no prompts or is not assigned', async () => {
        resolveProjects.resolves([{ id: 'proj-1' }, { id: 'proj-2' }, { id: 'proj-3' }]);
        peTransport.listAiModels.withArgs('ws-sub', 'proj-1').resolves({
          items: [aiModel(CHATGPT_PAID_MODEL_KEY, 0), null, { prompts_count: 5 }],
        });
        peTransport.listAiModels.withArgs('ws-sub', 'proj-2').resolves({
          items: [aiModel('search-gpt', 5)],
        });
        peTransport.listAiModels.withArgs('ws-sub', 'proj-3').resolves(undefined);
        expect(await isChatgptPaidEligible(site, context)).to.be.false;
        expect(peTransport.listAiModels.calledThrice).to.be.true;
        expect(createElementsTransport.called).to.be.false;
        expect(context.log.info.calledWithMatch(/does not track ChatGPT Paid/)).to.be.true;
      });

      it('excludes ChatGPT Paid when the sub-workspace has no projects', async () => {
        resolveProjects.resolves([]);
        expect(await isChatgptPaidEligible(site, context)).to.be.false;
        expect(peTransport.listAiModels.called).to.be.false;
        expect(createElementsTransport.called).to.be.false;
      });

      it('reads a shared-workspace brand from its live, distinct Semrush projects', async () => {
        resolveBrandWorkspace.resolves({
          mode: 'flat', workspaceId: 'ws-parent', parentWorkspaceId: 'ws-parent',
        });
        context.dataAccess.BrandSemrushProject.allByBrandId.resolves([
          { getSemrushProjectId: () => 'proj-1' },
          { getSemrushProjectId: () => 'proj-1' },
          { getSemrushProjectId: () => 'proj-deleted', getDeletedAt: () => '2026-01-01T00:00:00Z' },
        ]);
        peTransport.listAiModels.resolves({ items: [aiModel(CHATGPT_PAID_MODEL_KEY, 1)] });
        expect(await isChatgptPaidEligible(site, context)).to.be.true;
        expect(resolveProjects.called).to.be.false;
        expect(peTransport.listAiModels.calledOnceWith('ws-parent', 'proj-1', AI_MODELS_OPTS))
          .to.be.true;
      });

      it('excludes a shared-workspace brand with no projects without any lookup', async () => {
        resolveBrandWorkspace.resolves({
          mode: 'flat', workspaceId: 'ws-parent', parentWorkspaceId: 'ws-parent',
        });
        context.dataAccess.BrandSemrushProject.allByBrandId.resolves([]);
        expect(await isChatgptPaidEligible(site, context)).to.be.false;
        expect(peTransport.listAiModels.called).to.be.false;
        expect(createElementsTransport.called).to.be.false;
      });

      it('falls back to Semrush Elements when the promise token cannot be exchanged', async () => {
        resolveSemrushImsToken.rejects(new Error('Invalid or expired promise token'));
        transport.fetchElement.resolves(promptRows(1));
        expect(await isChatgptPaidEligible(site, context)).to.be.true;
        expect(createSerenityTransport.called).to.be.false;
        expect(transport.fetchElement.calledOnceWith(
          'ws-sub',
          ELEMENT_IDS.PROMPTS,
          chatgptPaidPayload(),
          CALL_OPTS,
        )).to.be.true;
        expect(context.log.warn.calledWithMatch(new RegExp(
          `Could not use x-promise-token for site ${SITE_ID} \\(https://example.com\\).*Invalid or expired`,
        ))).to.be.true;
      });

      it('falls back to Semrush Elements when the Project Engine lookup fails', async () => {
        peTransport.listAiModels.rejects(new Error('Semrush 403'));
        transport.fetchElement.resolves(promptRows(2));
        expect(await isChatgptPaidEligible(site, context)).to.be.true;
        expect(transport.fetchElement.calledOnce).to.be.true;
        expect(context.log.warn.calledWithMatch(
          new RegExp(`Project Engine lookup failed for brand ${BRAND_A} on site ${SITE_ID} \\(https://example.com\\).*Semrush 403`),
        )).to.be.true;
        expect(context.log.info.calledWithMatch(`tracks ChatGPT Paid [${BRAND_A}=elements:tracked]`))
          .to.be.true;
      });

      it('falls back per brand and creates the Elements transport once', async () => {
        listBrandIdsForSite.resolves(new Set([BRAND_A, BRAND_B]));
        resolveProjects.rejects(new Error('Semrush 500'));
        expect(await isChatgptPaidEligible(site, context)).to.be.false;
        expect(createElementsTransport.calledOnce).to.be.true;
        expect(transport.fetchElement.calledTwice).to.be.true;
      });

      it('throws when both Project Engine and Elements fail', async () => {
        peTransport.listAiModels.rejects(new Error('Semrush 403'));
        transport.fetchElement.rejects(new Error('boom'));
        await expect(evaluateChatgptPaidEligibility(site, context)).to.be.rejectedWith(
          `Semrush lookup failed for brand ${BRAND_A} (Project Engine: Semrush 403; Elements: boom)`,
        );
        expect(context.log.warn.calledWithMatch(/Project Engine lookup failed.*Semrush 403/)).to.be.true;
      });

      it('throws when the token exchange and Elements both fail', async () => {
        resolveSemrushImsToken.rejects(new Error('Invalid or expired promise token'));
        transport.fetchElement.rejects(new Error('Semrush 429'));
        await expect(evaluateChatgptPaidEligibility(site, context)).to.be.rejectedWith(
          `Semrush lookup failed for brand ${BRAND_A} (Elements: Semrush 429)`,
        );
        expect(peTransport.listAiModels.called).to.be.false;
        expect(context.log.warn.calledWithMatch(/Could not use x-promise-token/)).to.be.true;
      });

      it('records only the needed fields of the published chatgpt-paid ai_models row', async () => {
        const paidRow = {
          ...aiModel(CHATGPT_PAID_MODEL_KEY, 628),
          internal: 'not stored',
        };
        paidRow.model = { ...paidRow.model, name: 'ChatGPT Paid', icon: 'https://cdn/icon.svg' };
        resolveProjects.resolves([{ id: 'proj-1' }, { id: 'proj-2' }, { id: 'proj-3' }]);
        peTransport.listAiModels.withArgs('ws-sub', 'proj-1').resolves({
          items: [aiModel('search-gpt', 628), paidRow],
        });
        peTransport.listAiModels.withArgs('ws-sub', 'proj-3').resolves({
          items: [aiModel(CHATGPT_PAID_MODEL_KEY, 0)],
        });
        const { evidence } = await evaluateChatgptPaidEligibility(site, context);
        expect(evidence).to.deep.include({
          include: true,
          promiseToken: 'exchanged',
          brands: [{
            brandId: BRAND_A,
            mode: 'subworkspace',
            workspaceId: 'ws-sub',
            source: 'project-engine',
            tracked: true,
            projects: [
              {
                projectId: 'proj-1',
                chatgptPaid: {
                  id: paidRow.id,
                  model: { id: paidRow.model.id, key: CHATGPT_PAID_MODEL_KEY, name: 'ChatGPT Paid' },
                  prompts_count: 628,
                },
              },
              { projectId: 'proj-2', chatgptPaid: null },
              {
                projectId: 'proj-3',
                chatgptPaid: {
                  id: `assignment-${CHATGPT_PAID_MODEL_KEY}`,
                  model: { id: `model-${CHATGPT_PAID_MODEL_KEY}`, key: CHATGPT_PAID_MODEL_KEY, name: null },
                  prompts_count: 0,
                },
              },
            ],
          }],
        });
      });

      it('redacts upstream Project Engine errors in the stored evidence', async () => {
        peTransport.listAiModels.rejects(new SerenityTransportError(
          403,
          'GET https://gateway.internal/v1/workspaces/ws-sub/projects/proj-sub/ai_models failed',
        ));
        transport.fetchElement.resolves(promptRows(1));
        const { evidence } = await evaluateChatgptPaidEligibility(site, context);
        expect(evidence.brands[0].projectEngineError).to.equal('Upstream authorization failed (403)');
        expect(JSON.stringify(evidence)).to.not.include('gateway.internal');
        expect(context.log.warn.calledWithMatch(/Project Engine lookup failed .*gateway\.internal/))
          .to.be.true;
      });

      it('records the Project Engine error and the Elements result after a fallback', async () => {
        peTransport.listAiModels.rejects(new Error('Semrush 403'));
        transport.fetchElement.resolves(promptRows(5));
        const { evidence } = await evaluateChatgptPaidEligibility(site, context);
        expect(evidence.promiseToken).to.equal('exchanged');
        expect(evidence.brands[0]).to.include({
          source: 'elements', projectEngineError: 'Semrush 403', tracked: true, promptRowsReturned: 5,
        });
      });

      it('records a failed token exchange', async () => {
        resolveSemrushImsToken.rejects(new Error('Invalid or expired promise token'));
        transport.fetchElement.resolves(promptRows(1));
        const { evidence } = await evaluateChatgptPaidEligibility(site, context);
        expect(evidence).to.include({
          promiseToken: 'exchange-failed',
          promiseTokenError: 'Invalid or expired promise token',
        });
        expect(evidence.brands[0]).to.not.have.property('projectEngineError');
      });

      it('skips both lookups for DRS sites', async () => {
        isSerenityActiveForBrand.resolves(false);
        expect(await isChatgptPaidEligible(site, context)).to.be.false;
        expect(resolveSemrushImsToken.called).to.be.false;
        expect(createElementsTransport.called).to.be.false;
      });
    });
  });
});
