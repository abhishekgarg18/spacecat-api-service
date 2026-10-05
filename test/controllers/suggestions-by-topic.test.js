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
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';
import {
  SUGGESTION_TOPIC_LOOKUP,
  SUGGESTION_CLAIM_LOOKUP,
} from '../../src/support/lookup-by-topic.js';

use(sinonChai);

const SITE_ID = '9a8b7c6d-5e4f-4a3b-2c1d-0e9f8a7b6c5d';
const OTHER_SITE_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

const PLG_HEADERS = {
  pathInfo: { headers: { 'x-client-type': 'sites-optimizer-ui', 'x-view-as-trial': 'true' } },
};

// Engine, response mapping and embedding-client factory are stubbed (covered in
// test/support/lookup-by-topic.test.js); this covers only the controller's own responsibilities.
describe('SuggestionsController.getByTopic / getByClaim', function () {
  this.timeout(20000); // esmock cold-start on the first load of the controller graph
  const sandbox = sinon.createSandbox();
  let controller;
  let lookupByTopicStub;
  let factoryStub;
  let getClientStub;
  let hasAccessStub;
  let hasAdminAccessStub;
  let hasS2SCapabilityStub;
  let isS2SConsumerStub;
  let siteFindByIdStub;
  let opptyBatchStub;
  let suggBatchStub;
  let splitStub;
  let dataAccess;
  let log;

  const build = async () => {
    const SuggestionsController = await esmock('../../src/controllers/suggestions.js', {
      '../../src/support/lookup-by-topic.js': {
        lookupByTopicResponse: lookupByTopicStub,
        lookupEmbeddingClientFactory: factoryStub,
      },
      '../../src/support/access-control-util.js': {
        default: {
          fromContext: () => ({
            hasAccess: hasAccessStub,
            hasAdminAccess: hasAdminAccessStub,
            hasS2SCapability: hasS2SCapabilityStub,
          }),
          isS2SConsumer: isS2SConsumerStub,
        },
      },
    });
    controller = SuggestionsController({ dataAccess, log }, {}, {});
  };

  const endpoints = [
    {
      method: 'getByTopic', inputKey: 'topics', contract: SUGGESTION_TOPIC_LOOKUP,
    },
    {
      method: 'getByClaim', inputKey: 'claims', contract: SUGGESTION_CLAIM_LOOKUP,
    },
  ];

  beforeEach(() => {
    lookupByTopicStub = sandbox.stub().resolves({ status: 200 });
    getClientStub = sandbox.stub();
    factoryStub = sandbox.stub().returns(getClientStub);
    hasAccessStub = sandbox.stub().resolves(true);
    hasAdminAccessStub = sandbox.stub().returns(false);
    hasS2SCapabilityStub = sandbox.stub().resolves({ allowed: false, reason: 'missing-capability' });
    isS2SConsumerStub = sandbox.stub().returns(false);
    siteFindByIdStub = sandbox.stub().resolves({ getId: () => SITE_ID });
    opptyBatchStub = sandbox.stub().resolves({ data: [] });
    suggBatchStub = sandbox.stub().resolves({ data: [] });
    splitStub = sandbox.stub().resolves({ grantedIds: [] });
    log = {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    };
    dataAccess = {
      Opportunity: { batchGetByKeys: opptyBatchStub },
      Suggestion: { batchGetByKeys: suggBatchStub },
      SuggestionGrant: { splitSuggestionsByGrantStatus: splitStub },
      Site: { findById: siteFindByIdStub },
      services: { postgrestClient: { from: () => {} } },
    };
  });

  afterEach(() => sandbox.restore());

  const sugg = (id, opportunityId, rank) => ({
    getId: () => id,
    getOpportunityId: () => opportunityId,
    getStatus: () => 'NEW',
    getRank: () => rank,
  });
  const oppty = (id, type, { siteId = SITE_ID, status = 'NEW' } = {}) => ({
    getId: () => id, getSiteId: () => siteId, getType: () => type, getStatus: () => status,
  });

  endpoints.forEach(({ method, inputKey, contract }) => {
    describe(method, () => {
      const call = (over = {}) => controller[method]({
        params: { siteId: SITE_ID },
        data: { [inputKey]: ['pricing'] },
        env: {},
        log,
        ...over,
      });

      it('returns 400 for an invalid locale', async () => {
        await build();
        const res = await call({ data: { [inputKey]: ['x'], locale: 'not a locale!!' } });
        expect(res.status).to.equal(400);
      });

      it('returns 400 for an invalid site id', async () => {
        await build();
        const res = await call({ params: { siteId: 'nope' } });
        expect(res.status).to.equal(400);
      });

      it('returns 404 when the site does not exist', async () => {
        siteFindByIdStub.resolves(null);
        await build();
        expect((await call()).status).to.equal(404);
      });

      it('returns 403 when the caller lacks access', async () => {
        hasAccessStub.resolves(false);
        await build();
        expect((await call()).status).to.equal(403);
      });

      it('returns 503 when the postgrest client is unavailable', async () => {
        dataAccess.services = {};
        await build();
        const res = await call();
        expect(res.status).to.equal(503);
        expect(lookupByTopicStub).to.not.have.been.called;
      });

      it('passes the request context\'s embedding-client factory to the engine', async () => {
        await build();
        await call({ env: { AZURE_EMBEDDING_DEPLOYMENT: 'd' } });
        expect(factoryStub).to.have.been.calledOnce;
        expect(factoryStub.firstCall.args[0].env).to.deep.equal({ AZURE_EMBEDDING_DEPLOYMENT: 'd' });
        expect(lookupByTopicStub.firstCall.args[1]).to.equal(getClientStub);
        expect(getClientStub).to.not.have.been.called;
      });

      it('delegates to the engine with the suggestion contract and env-derived minScore', async () => {
        await build();
        const res = await call({ env: { LOOKUP_SEMANTIC_MIN_SCORE: '0.35' }, data: { [inputKey]: ['a', 'b'] } });
        expect(res.status).to.equal(200);
        const cfg = lookupByTopicStub.firstCall.args[2];
        expect(cfg).to.include({
          siteId: SITE_ID,
          defaultMinScore: 0.35,
          mapKey: 'suggestions',
          endpoint: contract.endpoint,
          label: contract.label,
          inputKey: contract.inputKey,
          search: contract.search,
        });
        expect(cfg.rawInputs).to.deep.equal(['a', 'b']);
        expect(cfg.forceFields).to.deep.equal(['id', 'opportunityId']);
        expect(cfg.defaultExcludedStatuses).to.deep.equal(['SKIPPED', 'REJECTED', 'OUTDATED']);
        expect(cfg.searchParams.opportunityStatuses).to.deep.equal(['NEW', 'IN_PROGRESS', 'RESOLVED']);
      });

      it('falls back to the default minScore and warns on an invalid env value', async () => {
        await build();
        await call({ env: { LOOKUP_SEMANTIC_MIN_SCORE: '7' } });
        expect(lookupByTopicStub.firstCall.args[2].defaultMinScore).to.equal(0.5);
        expect(log.warn).to.have.been.calledWithMatch(/invalid LOOKUP_SEMANTIC_MIN_SCORE/);
        await call();
        expect(lookupByTopicStub.secondCall.args[2].defaultMinScore).to.equal(0.5);
      });

      it('passes no body when context.data is missing', async () => {
        await build();
        await call({ data: undefined });
        const cfg = lookupByTopicStub.firstCall.args[2];
        expect(cfg.rawInputs).to.equal(undefined);
        expect(cfg.params).to.deep.equal({});
      });

      ['true', 1, {}].forEach((value) => {
        it(`returns 400 for includeOpportunities=${JSON.stringify(value)}`, async () => {
          await build();
          const res = await call({ data: { [inputKey]: ['x'], includeOpportunities: value } });
          expect(res.status).to.equal(400);
          expect((await res.json()).message).to.equal('includeOpportunities must be a boolean');
          expect(lookupByTopicStub).to.not.have.been.called;
        });
      });

      [undefined, null, false].forEach((value) => {
        it(`adds no opportunities map for includeOpportunities=${value}`, async () => {
          await build();
          await call({ data: { [inputKey]: ['x'], includeOpportunities: value } });
          expect(lookupByTopicStub.firstCall.args[2]).to.not.have.property('buildExtras');
        });
      });

      describe('includeOpportunities for S2S consumers', () => {
        const withOpportunities = { data: { [inputKey]: ['x'], includeOpportunities: true } };

        it('needs no opportunity:read for a caller that is not an S2S consumer', async () => {
          await build();
          await call(withOpportunities);
          expect(hasS2SCapabilityStub).to.not.have.been.called;
          expect(lookupByTopicStub.firstCall.args[2]).to.have.property('buildExtras');
        });

        it('returns 403 before any lookup when the S2S consumer lacks opportunity:read', async () => {
          isS2SConsumerStub.returns(true);
          hasS2SCapabilityStub.resolves({
            allowed: false, reason: 'missing-capability', clientId: 'c1', consumerId: 'k1',
          });
          await build();
          const res = await call(withOpportunities);
          expect(res.status).to.equal(403);
          expect((await res.json()).message).to.equal('includeOpportunities requires opportunity:read');
          expect(hasS2SCapabilityStub).to.have.been.calledOnceWith('opportunity:read');
          expect(lookupByTopicStub).to.not.have.been.called;
          expect(log.info).to.have.been.calledWithMatch(
            `[acl] Denied includeOpportunities on ${contract.endpoint} - reason=missing-capability clientId=c1 consumerId=k1`,
          );
        });

        it('logs n/a ids when the denial carries none', async () => {
          isS2SConsumerStub.returns(true);
          await build();
          expect((await call(withOpportunities)).status).to.equal(403);
          expect(log.info).to.have.been.calledWithMatch('clientId=n/a consumerId=n/a');
        });

        it('adds the map for an S2S consumer holding opportunity:read', async () => {
          isS2SConsumerStub.returns(true);
          hasS2SCapabilityStub.resolves({ allowed: true, reason: 'granted' });
          await build();
          await call(withOpportunities);
          expect(lookupByTopicStub.firstCall.args[2]).to.have.property('buildExtras');
        });

        it('skips the capability check for an S2S admin or without the flag', async () => {
          isS2SConsumerStub.returns(true);
          hasAdminAccessStub.returns(true);
          await build();
          await call(withOpportunities);
          hasAdminAccessStub.returns(false);
          await call();
          expect(hasS2SCapabilityStub).to.not.have.been.called;
          expect(lookupByTopicStub).to.have.been.calledTwice;
        });
      });

      describe('visible entity types', () => {
        const allowedFor = async (over) => {
          await build();
          await call(over);
          return lookupByTopicStub.firstCall.args[2].allowedEntityTypes;
        };
        const filtered = async (over) => {
          opptyBatchStub.resolves({
            data: [oppty('o1', 'cited-analysis'), oppty('o2', 'reddit-analysis'), oppty('o3', 'cwv')],
          });
          splitStub.resolves({ grantedIds: ['s1', 's2', 's3'] });
          await build();
          await call(over);
          const { filterEntities } = lookupByTopicStub.firstCall.args[2];
          const result = await filterEntities([sugg('s1', 'o1'), sugg('s2', 'o2'), sugg('s3', 'o3')]);
          return result.map((sg) => sg.getId());
        };

        it('passes no restriction for a caller without FACS scoping or PLG', async () => {
          expect(await allowedFor()).to.equal(null);
        });

        it('passes the FACS composite types', async () => {
          expect(await allowedFor({ attributes: { facsComposite: { values: ['reddit-analysis'] } } }))
            .to.deep.equal(['reddit-analysis']);
        });

        it('passes no restriction for a wildcard composite', async () => {
          expect(await allowedFor({ attributes: { facsComposite: { values: 'all' } } }))
            .to.equal(null);
        });

        it('passes no types when FACS is enabled without a composite (fail closed)', async () => {
          expect(await allowedFor({ attributes: { facs: { enabled: true } } })).to.deep.equal([]);
        });

        it('narrows to the Summit-PLG types when PLG is on, intersected with FACS', async () => {
          expect(await allowedFor(PLG_HEADERS)).to.deep.equal(['cwv', 'alt-text', 'broken-backlinks']);
          await call({ ...PLG_HEADERS, attributes: { facsComposite: { values: ['cwv', 'cited-analysis'] } } });
          expect(lookupByTopicStub.secondCall.args[2].allowedEntityTypes).to.deep.equal(['cwv']);
        });

        it('filterEntities keeps every type without FACS scoping or PLG', async () => {
          expect(await filtered()).to.deep.equal(['s1', 's2', 's3']);
        });

        it('filterEntities drops types outside the FACS composite', async () => {
          expect(await filtered({ attributes: { facsComposite: { values: ['reddit-analysis'] } } }))
            .to.deep.equal(['s2']);
        });

        it('filterEntities returns nothing when FACS is enabled without a composite', async () => {
          expect(await filtered({ attributes: { facs: { enabled: true } } })).to.deep.equal([]);
        });

        it('filterEntities drops granted suggestions of non-PLG types when PLG is on', async () => {
          // All three are granted, so only the PLG type filter can drop s1 and s2.
          expect(await filtered(PLG_HEADERS)).to.deep.equal(['s3']);
        });
      });
    });
  });

  describe('engine callbacks', () => {
    const cfgFor = async (over = {}) => {
      await build();
      await controller.getByTopic({
        params: { siteId: SITE_ID }, data: { topics: ['x'] }, env: {}, log, ...over,
      });
      return lookupByTopicStub.firstCall.args[2];
    };

    it('fetchEntities batch-gets suggestions by id', async () => {
      const s = sugg('s1', 'o1');
      suggBatchStub.resolves({ data: [s] });
      const { fetchEntities } = await cfgFor();
      expect(await fetchEntities(['s1'])).to.deep.equal([s]);
      expect(suggBatchStub).to.have.been.calledWith([{ suggestionId: 's1' }]);
      suggBatchStub.resolves({});
      expect(await fetchEntities(['s1'])).to.deep.equal([]);
    });

    it('filterEntities drops foreign-site, hidden-status, and non-permitted parents', async () => {
      opptyBatchStub.resolves({
        data: [
          oppty('o1', 'cited-analysis'),
          oppty('o2', 'reddit-analysis'),
          oppty('o3', 'cited-analysis', { siteId: OTHER_SITE_ID }),
          oppty('o4', 'cited-analysis', { status: 'IGNORED' }),
        ],
      });
      const { filterEntities } = await cfgFor({ attributes: { facsComposite: { values: ['cited-analysis'] } } });
      const result = await filterEntities([
        sugg('s1', 'o1'), sugg('s2', 'o2'), sugg('s3', 'o3'), sugg('s4', 'o4'),
      ]);
      expect(result.map((s) => s.getId())).to.deep.equal(['s1']);
      expect(log.warn).to.have.been.calledWithMatch(/whose siteId did not match/);
      expect(log.warn).to.have.been.calledWithMatch(/with a hidden status/);
    });

    it('filterEntities tolerates a missing batch result', async () => {
      opptyBatchStub.resolves({});
      const { filterEntities } = await cfgFor();
      expect(await filterEntities([sugg('s1', 'o1')])).to.deep.equal([]);
    });

    it('filterEntities keeps only granted PLG-type suggestions when PLG is on', async () => {
      opptyBatchStub.resolves({ data: [oppty('o1', 'cwv'), oppty('o2', 'cited-analysis')] });
      // s2 is granted but under a non-PLG type; s3 is a PLG type but not granted.
      splitStub.resolves({ grantedIds: ['s1', 's2'] });
      const cfg = await cfgFor(PLG_HEADERS);
      const result = await cfg.filterEntities([sugg('s1', 'o1'), sugg('s3', 'o1'), sugg('s2', 'o2')]);
      expect(result.map((s) => s.getId())).to.deep.equal(['s1']);
      expect(splitStub).to.have.been.calledOnceWith(['s1', 's3']);
    });

    it('filterEntities fails closed when the grant lookup errors', async () => {
      opptyBatchStub.resolves({ data: [oppty('o1', 'cwv')] });
      splitStub.rejects(new Error('boom'));
      const { filterEntities } = await cfgFor(PLG_HEADERS);
      expect(await filterEntities([sugg('s1', 'o1')])).to.deep.equal([]);
    });

    describe('includeOpportunities', () => {
      const fullOppty = (id, type, data = {}) => ({
        getId: () => id,
        getSiteId: () => SITE_ID,
        getAuditId: () => 'a',
        getRunbook: () => '',
        getType: () => type,
        getData: () => data,
        getOrigin: () => 'AUTOMATION',
        getTitle: () => `title ${id}`,
        getDescription: () => 'd',
        getGuidance: () => ({}),
        getTags: () => [],
        getStatus: () => 'NEW',
        getCreatedAt: () => 'c',
        getUpdatedAt: () => 'u',
        getUpdatedBy: () => 'sys',
        getLastAuditedAt: () => 'l',
      });
      const extrasFor = async (over) => {
        opptyBatchStub.resolves({
          data: [
            fullOppty('o1', 'cited-analysis', { big: 1, i18n: { de_de: { title: 'Titel o1' } } }),
            fullOppty('o2', 'reddit-analysis'),
          ],
        });
        const cfg = await cfgFor({
          ...over, data: { topics: ['x'], includeOpportunities: true, ...over?.data },
        });
        const survivors = await cfg.filterEntities([sugg('s1', 'o1'), sugg('s2', 'o1'), sugg('s3', 'o2')]);
        return { cfg, survivors };
      };

      it('maps each surviving suggestion\'s parent once, to the lightweight fields', async () => {
        const { cfg, survivors } = await extrasFor({ data: { locale: 'de_de' } });
        expect(cfg.buildExtras(survivors)).to.deep.equal({
          opportunities: {
            o1: {
              id: 'o1', type: 'cited-analysis', status: 'NEW', title: 'Titel o1', updatedAt: 'u',
            },
            o2: {
              id: 'o2', type: 'reddit-analysis', status: 'NEW', title: 'title o2', updatedAt: 'u',
            },
          },
        });
        expect(cfg.buildExtras([])).to.deep.equal({ opportunities: {} });
      });

      it('never includes a parent dropped by the visibility checks', async () => {
        const { cfg, survivors } = await extrasFor({
          attributes: { facsComposite: { values: ['reddit-analysis'] } },
        });
        expect(Object.keys(cfg.buildExtras(survivors).opportunities)).to.deep.equal(['o2']);
      });

      it('never includes a parent whose only suggestion was dropped by the grant gate', async () => {
        opptyBatchStub.resolves({ data: [fullOppty('o1', 'cwv'), fullOppty('o2', 'cwv')] });
        splitStub.resolves({ grantedIds: ['s1'] });
        const cfg = await cfgFor({ ...PLG_HEADERS, data: { topics: ['x'], includeOpportunities: true } });
        const survivors = await cfg.filterEntities([sugg('s1', 'o1'), sugg('s3', 'o2')]);
        expect(Object.keys(cfg.buildExtras(survivors).opportunities)).to.deep.equal(['o1']);
      });
    });

    it('looks the Summit-PLG entitlement up once per request', async () => {
      const findEntitlement = sandbox.stub().resolves({ getTier: () => 'PLG' });
      dataAccess.Entitlement = { findByOrganizationIdAndProductCode: findEntitlement };
      siteFindByIdStub.resolves({ getId: () => SITE_ID, getOrganizationId: () => 'org-1' });
      opptyBatchStub.resolves({ data: [oppty('o1', 'cwv')] });
      splitStub.resolves({ grantedIds: ['s1'] });
      const cfg = await cfgFor({
        pathInfo: { headers: { 'x-client-type': 'sites-optimizer-ui' } },
      });
      expect(cfg.allowedEntityTypes).to.deep.equal(['cwv', 'alt-text', 'broken-backlinks']);
      const result = await cfg.filterEntities([sugg('s1', 'o1'), sugg('s2', 'o1')]);
      expect(result.map((sg) => sg.getId())).to.deep.equal(['s1']);
      expect(findEntitlement).to.have.been.calledOnce;
    });

    it('exposes id, status, match extras, DTO and tie-break callbacks', async () => {
      const cfg = await cfgFor();
      const a = sugg('s2', 'o1', 2);
      expect(cfg.getId(a)).to.equal('s2');
      expect(cfg.getStatus(a)).to.equal('NEW');
      expect(cfg.getMatchExtras(a)).to.deep.equal({ opportunityId: 'o1' });
      const sorted = [
        sugg('s3', 'o2', 1), sugg('s2', 'o1', 2), sugg('s1', 'o1', 2), sugg('s4', 'o1', 1),
        sugg('s5', 'o1', undefined),
      ].sort(cfg.compareTies).map((s) => s.getId());
      expect(sorted).to.deep.equal(['s5', 's4', 's1', 's2', 's3']);
      // A missing rank sorts as 0, on either side of the comparison.
      expect(cfg.compareTies(sugg('x', 'o1', 1), sugg('y', 'o1', undefined))).to.be.above(0);
      expect(cfg.compareTies(sugg('y', 'o1', undefined), sugg('x', 'o1', 1))).to.be.below(0);
      const dto = cfg.toFullDto({
        getId: () => 's1',
        getOpportunityId: () => 'o1',
        getType: () => 'CONTENT_UPDATE',
        getRank: () => 1,
        getStatus: () => 'NEW',
        getData: () => ({}),
        getKpiDeltas: () => ({}),
        getCreatedAt: () => 't',
        getUpdatedAt: () => 't',
        getUpdatedBy: () => 'u',
      });
      expect(dto).to.include({ id: 's1', opportunityId: 'o1' });
      expect(cfg.toLightweightDto({
        getId: () => 's1',
        getOpportunityId: () => 'o1',
        getType: () => 'CONTENT_UPDATE',
        getStatus: () => 'NEW',
        getRank: () => 1,
        getUpdatedAt: () => 't',
      })).to.deep.equal({
        id: 's1', opportunityId: 'o1', type: 'CONTENT_UPDATE', status: 'NEW', rank: 1, updatedAt: 't',
      });
    });
  });
});
