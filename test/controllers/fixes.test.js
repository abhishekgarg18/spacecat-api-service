/*
 * Copyright 2023 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

/* eslint-disable no-param-reassign */
/* eslint-disable no-use-before-define */

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import esmock from 'esmock';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import EntityRegistry from '@adobe-aem-sites/spacecat-shared-data-access/src/models/base/entity.registry.js';
// eslint-disable-next-line import/no-extraneous-dependencies -- snatched from shared-data-access
import * as electrodb from 'electrodb';
import * as crypto from 'crypto';

import { FixEntity, Suggestion } from '@adobe-aem-sites/spacecat-shared-data-access';
import AccessControlUtil from '../../src/support/access-control-util.js';
import { DISPATCHER_REDIRECT_CHANGE_TYPE, FixesController } from '../../src/controllers/fixes.js';
import { FixDto } from '../../src/dto/fix.js';
import { SuggestionDto } from '../../src/dto/suggestion.js';

use(chaiAsPromised);
use(sinonChai);

/**
 * @import type {
 *   FixEntityCollection,
 *   SuggestionCollection
 * } from '@adobe-aem-sites/spacecat-shared-data-access'
 *
 * @import type { RequestContext } from '../../src/controllers/fixes.js'
 */

describe('Fixes Controller', () => {
  // This must not be mocked, because index creation on the schema relies on side effects.
  // electrodb.Service() extends index definitions with `facets` properties.
  // Index accessor creation on collections relies on the presence of `facets`.
  const electroService = new electrodb.Service(EntityRegistry.getEntities());

  const sandbox = sinon.createSandbox();
  /** @type {AccessControlUtil} */
  let accessControlUtil;
  /** @type {FixesController} */
  let fixesController;
  /** @type {FixEntityCollection} */
  let fixEntityCollection;
  /** @type {FixEntitySuggestionCollection} */
  let fixEntitySuggestionCollection;
  /** @type {SuggestionCollection} */
  let suggestionCollection;
  /** @type {RequestContext} */
  let requestContext;
  let sqs;
  let opportunityGetStub;
  /**
   * @type {import('@adobe-aem-sites/spacecat-shared-data-access').SiteCollection
   *   & { findById: sinon.SinonStub }}
   */
  let dataAccess;

  const siteId = '86ef4aae-7296-417d-9658-8cd4c7edc374';
  const opportunityId = 'a3d2f1e9-5f4c-4e6b-8c7d-0c7b5a2f1a2f';
  const testExternalUserId = 'ABCD1234@AdobeOrg';

  const log = {
    ...console, debug: () => undefined, info: () => undefined, warn: () => undefined,
  };

  beforeEach(() => {
    const { fixEntity, opportunity, suggestion } = electroService.entities;
    sandbox.stub(fixEntity, 'create').callsFake(fakeCreateFix);
    sandbox.stub(fixEntity, 'upsert').callsFake(fakeCreateFix);
    sandbox.stub(suggestion, 'create').callsFake(fakeCreateSuggestion);
    sandbox.stub(suggestion, 'upsert').callsFake(fakeCreateSuggestion);
    opportunityGetStub = sandbox.stub(opportunity, 'get')
      .withArgs({ opportunityId })
      .callsFake((data) => ({ go: async () => ({ data: { ...data, siteId } }) }));

    const entityRegistry = new EntityRegistry({ postgrest: electroService, s3: null }, {}, log);
    dataAccess = entityRegistry.getCollections();
    fixEntityCollection = dataAccess.FixEntity;
    suggestionCollection = dataAccess.Suggestion;
    fixEntitySuggestionCollection = dataAccess.FixEntitySuggestion;
    sandbox.stub(fixEntityCollection, 'allByOpportunityId');
    sandbox.stub(fixEntityCollection, 'allByOpportunityIdAndStatus');
    sandbox.stub(fixEntityCollection, 'findById');
    sandbox.stub(fixEntityCollection, 'setSuggestionsForFixEntity');
    sandbox.stub(fixEntityCollection, 'getAllFixesWithSuggestionsByOpportunityId');
    sandbox.stub(fixEntityCollection, 'updateByKeys');
    sandbox.stub(fixEntityCollection, 'getSuggestionsByFixEntityId');
    sandbox.stub(suggestionCollection, 'bulkUpdateStatus');
    sandbox.stub(suggestionCollection, 'all');
    sandbox.stub(suggestionCollection, 'allByIndexKeys');
    sandbox.stub(suggestionCollection, 'findById');
    sandbox.stub(suggestionCollection, 'getFixEntitiesBySuggestionId').resolves([]);
    sandbox.stub(fixEntitySuggestionCollection, 'createMany');
    sandbox.stub(fixEntitySuggestionCollection, 'allByIndexKeys');
    sandbox.stub(fixEntitySuggestionCollection, 'removeByIndexKeys');
    sandbox.stub(fixEntitySuggestionCollection, 'allByFixEntityId');
    sandbox.stub(fixEntitySuggestionCollection, 'allBySuggestionId');
    sandbox.stub(suggestionCollection, 'batchGetByKeys');
    sandbox.stub(dataAccess.Site.entity, 'get').returns({
      go: async () => ({ data: { siteId } }),
    });

    accessControlUtil = sandbox.createStubInstance(AccessControlUtil);
    accessControlUtil.hasAccess.resolves(true);
    accessControlUtil.hasS2SCapability.resolves({ allowed: false, reason: 'not-s2s' });
    sqs = { sendMessage: sandbox.stub().resolves() };
    fixesController = new FixesController({
      dataAccess,
      log,
      sqs,
      env: { AUTOFIX_JOBS_QUEUE: 'autofix-jobs-queue' },
    }, accessControlUtil);
    requestContext = {
      params: { siteId, opportunityId },
    };
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('Fixes for an opportunity', () => {
    it('responds 403 if the request does not have authorization/access', async () => {
      accessControlUtil.hasAccess.resolves(false);
      const response = await fixesController.getAllForOpportunity(requestContext);
      expect(response).includes({ status: 403 });
      expect(await response.json()).deep.equals({
        message: 'Only users belonging to the organization may access fix entities.',
      });
    });

    it('returns 400 for non-underscore locale format on getAllForOpportunity', async () => {
      requestContext.data = { locale: 'en-US' };
      const response = await fixesController.getAllForOpportunity(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'Invalid locale format' });
    });

    it('applies locale to embedded suggestion titles in getAllForOpportunity', async () => {
      const mockOpportunity = {
        getSiteId: () => siteId,
        getType: () => 'test-opportunity-type',
      };
      const suggestion = await suggestionCollection.create({
        opportunityId,
        data: {
          title: 'English title',
          i18n: { fr_fr: { title: 'Titre français' } },
        },
      });
      suggestion.getOpportunity = () => mockOpportunity;

      const fixEntity = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        changeDetails: { arbitrary: 'value 1' },
      });
      // eslint-disable-next-line no-underscore-dangle
      fixEntity._suggestions = [suggestion];

      fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
        .withArgs(opportunityId)
        .resolves([{ fixEntity, suggestions: [suggestion] }]);

      requestContext.data = { locale: 'fr_fr' };
      const response = await fixesController.getAllForOpportunity(requestContext);

      expect(response).includes({ status: 200 });
      const result = await response.json();
      expect(result[0].suggestions[0].data.title).to.equal('Titre français');
      expect(result[0].suggestions[0].data).to.not.have.property('i18n');
    });

    it('can get all fixes for an opportunity', async () => {
      const fixEntities = await Promise.all([
        fixEntityCollection.create({
          type: Suggestion.TYPES.CONTENT_UPDATE,
          opportunityId,
          changeDetails: { arbitrary: 'value 1' },
        }),
        fixEntityCollection.create({
          type: Suggestion.TYPES.REDIRECT_UPDATE,
          opportunityId,
          changeDetails: { arbitrary: 'value 2' },
        }),
        fixEntityCollection.create({
          type: Suggestion.TYPES.METADATA_UPDATE,
          opportunityId,
          changeDetails: { arbitrary: 'value 3' },
        }),
      ]);
      fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
        .withArgs(opportunityId)
        .resolves(fixEntities.map((fixEntity) => ({ fixEntity, suggestions: [] })));

      const response = await fixesController.getAllForOpportunity(requestContext);

      expect(response).includes({ status: 200 });
      expect(await response.json()).deep.equals(fixEntities.map(FixDto.toJSON));
    });

    it('hydrates executedByUser by resolving executedBy via IMS admin profile', async () => {
      const mockImsClient = {
        getImsAdminProfile: sandbox.stub().resolves({
          first_name: 'John',
          last_name: 'Doe',
          email: 'john.doe@example.com',
        }),
      };
      fixesController = new FixesController(
        { dataAccess, log, imsClient: mockImsClient },
        accessControlUtil,
      );

      const fixEntity = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        executedBy: testExternalUserId,
        changeDetails: { arbitrary: 'value 1' },
      });
      fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
        .withArgs(opportunityId)
        .resolves([{ fixEntity, suggestions: [] }]);

      const response = await fixesController.getAllForOpportunity(requestContext);

      expect(response).includes({ status: 200 });
      const result = await response.json();
      expect(result[0]).to.have.property('executedByUser');
      expect(result[0].executedByUser).to.deep.equal({
        firstName: 'John',
        lastName: 'Doe',
        email: 'john.doe@example.com',
      });
      expect(result[0]).to.have.property('executedBy', testExternalUserId);
      expect(mockImsClient.getImsAdminProfile).to.have.been.calledOnceWith(testExternalUserId);
    });

    it('omits executedByUser when IMS profile lookup fails', async () => {
      const mockImsClient = {
        getImsAdminProfile: sandbox.stub().rejects(new Error('IMS unavailable')),
      };
      fixesController = new FixesController(
        { dataAccess, log, imsClient: mockImsClient },
        accessControlUtil,
      );

      const fixEntity = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        executedBy: testExternalUserId,
        changeDetails: { arbitrary: 'value 1' },
      });
      fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
        .withArgs(opportunityId)
        .resolves([{ fixEntity, suggestions: [] }]);

      const response = await fixesController.getAllForOpportunity(requestContext);

      expect(response).includes({ status: 200 });
      const result = await response.json();
      expect(result[0]).to.not.have.property('executedByUser');
    });

    it('omits executedByUser when imsClient is not configured', async () => {
      const fixEntity = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        executedBy: testExternalUserId,
        changeDetails: { arbitrary: 'value 1' },
      });
      fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
        .withArgs(opportunityId)
        .resolves([{ fixEntity, suggestions: [] }]);

      const response = await fixesController.getAllForOpportunity(requestContext);

      expect(response).includes({ status: 200 });
      const result = await response.json();
      expect(result[0]).to.not.have.property('executedByUser');
    });

    it('hydrates executedByUser when executedBy is a hex org ID (HEXID@HEXORGID format)', async () => {
      const hexOrgUserId = 'B90A1E07680B608F0A494028@9bcd5ee55f43b6f30a494212';
      const mockImsClient = {
        getImsAdminProfile: sandbox.stub().resolves({
          first_name: 'Jane',
          last_name: 'Smith',
          email: 'jane.smith@example.com',
        }),
      };
      fixesController = new FixesController(
        { dataAccess, log, imsClient: mockImsClient },
        accessControlUtil,
      );

      const fixEntity = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        executedBy: hexOrgUserId,
        changeDetails: { arbitrary: 'value 1' },
      });
      fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
        .withArgs(opportunityId)
        .resolves([{ fixEntity, suggestions: [] }]);

      const response = await fixesController.getAllForOpportunity(requestContext);

      expect(response).includes({ status: 200 });
      const result = await response.json();
      expect(result[0]).to.have.property('executedByUser');
      expect(result[0].executedByUser).to.deep.equal({
        firstName: 'Jane',
        lastName: 'Smith',
        email: 'jane.smith@example.com',
      });
      expect(mockImsClient.getImsAdminProfile).to.have.been.calledOnceWith(hexOrgUserId);
    });

    it('hydrates executedByUser when executedBy has an account-type suffix (reference/trial org)', async () => {
      const suffixedUserId = 'AE751E8367B35D520A495CD3@41a2251964070a8d495fcd.e';
      const mockImsClient = {
        getImsAdminProfile: sandbox.stub().resolves({
          first_name: 'Sandesh',
          last_name: 'Sinha',
          email: 'sandsinh@adobe.com',
        }),
      };
      fixesController = new FixesController(
        { dataAccess, log, imsClient: mockImsClient },
        accessControlUtil,
      );

      const fixEntity = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        executedBy: suffixedUserId,
        changeDetails: { arbitrary: 'value 1' },
      });
      fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
        .withArgs(opportunityId)
        .resolves([{ fixEntity, suggestions: [] }]);

      const response = await fixesController.getAllForOpportunity(requestContext);

      expect(response).includes({ status: 200 });
      const result = await response.json();
      expect(result[0]).to.have.property('executedByUser');
      expect(result[0].executedByUser).to.deep.equal({
        firstName: 'Sandesh',
        lastName: 'Sinha',
        email: 'sandsinh@adobe.com',
      });
      expect(mockImsClient.getImsAdminProfile).to.have.been.calledOnceWith(suffixedUserId);
    });

    it('skips IMS lookup when executedBy is a plain email address', async () => {
      const mockImsClient = {
        getImsAdminProfile: sandbox.stub().resolves({
          first_name: 'John',
          last_name: 'Doe',
          email: 'john.doe@example.com',
        }),
      };
      fixesController = new FixesController(
        { dataAccess, log, imsClient: mockImsClient },
        accessControlUtil,
      );

      const fixEntity = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        executedBy: 'rpapani@adobe.com',
        changeDetails: { arbitrary: 'value 1' },
      });
      fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
        .withArgs(opportunityId)
        .resolves([{ fixEntity, suggestions: [] }]);

      const response = await fixesController.getAllForOpportunity(requestContext);

      expect(response).includes({ status: 200 });
      const result = await response.json();
      expect(result[0]).to.not.have.property('executedByUser');
      expect(mockImsClient.getImsAdminProfile).to.not.have.been.called;
    });

    [
      { label: 'two-letter account-type suffix', id: 'AE751E8367B35D520A495CD3@41a2251964070a8d495fcd.ee' },
      { label: 'digit account-type suffix', id: 'AE751E8367B35D520A495CD3@41a2251964070a8d495fcd.1' },
      { label: 'trailing dot without suffix', id: 'AE751E8367B35D520A495CD3@41a2251964070a8d495fcd.' },
      { label: 'hex run exceeding the upper bound', id: `AE751E8367B35D520A495CD3@${'a'.repeat(41)}` },
    ].forEach(({ label, id }) => {
      it(`skips IMS lookup when executedBy has a ${label}`, async () => {
        const mockImsClient = {
          getImsAdminProfile: sandbox.stub().resolves({
            first_name: 'John',
            last_name: 'Doe',
            email: 'john.doe@example.com',
          }),
        };
        fixesController = new FixesController(
          { dataAccess, log, imsClient: mockImsClient },
          accessControlUtil,
        );

        const fixEntity = await fixEntityCollection.create({
          type: Suggestion.TYPES.CONTENT_UPDATE,
          opportunityId,
          executedBy: id,
          changeDetails: { arbitrary: 'value 1' },
        });
        fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
          .withArgs(opportunityId)
          .resolves([{ fixEntity, suggestions: [] }]);

        const response = await fixesController.getAllForOpportunity(requestContext);

        expect(response).includes({ status: 200 });
        const result = await response.json();
        expect(result[0]).to.not.have.property('executedByUser');
        expect(mockImsClient.getImsAdminProfile).to.not.have.been.called;
      });
    });

    it('skips IMS lookup when no fix has executedBy', async () => {
      const mockImsClient = {
        getImsAdminProfile: sandbox.stub().resolves({
          first_name: 'John',
          last_name: 'Doe',
          email: 'john.doe@example.com',
        }),
      };
      fixesController = new FixesController(
        { dataAccess, log, imsClient: mockImsClient },
        accessControlUtil,
      );

      // empty string bypasses fakeCreateFix's `??= 'test user'` default and is
      // stripped by filter(Boolean) inside the controller, so userIds is empty.
      const fixEntity = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        executedBy: '',
        changeDetails: { arbitrary: 'value 1' },
      });
      fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
        .withArgs(opportunityId)
        .resolves([{ fixEntity, suggestions: [] }]);

      const response = await fixesController.getAllForOpportunity(requestContext);

      expect(response).includes({ status: 200 });
      const result = await response.json();
      expect(result[0]).to.not.have.property('executedByUser');
      expect(mockImsClient.getImsAdminProfile).to.not.have.been.called;
    });

    it('logs a warning and omits executedByUser when IMS lookup throws synchronously', async () => {
      const warnSpy = sandbox.spy();
      const errorMessage = 'IMS client misconfigured';
      const mockImsClient = {
        getImsAdminProfile: sandbox.stub().throws(new Error(errorMessage)),
      };
      fixesController = new FixesController(
        { dataAccess, log: { ...log, warn: warnSpy }, imsClient: mockImsClient },
        accessControlUtil,
      );

      const fixEntity = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        executedBy: testExternalUserId,
        changeDetails: { arbitrary: 'value 1' },
      });
      fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
        .withArgs(opportunityId)
        .resolves([{ fixEntity, suggestions: [] }]);

      const response = await fixesController.getAllForOpportunity(requestContext);

      expect(response).includes({ status: 200 });
      const result = await response.json();
      expect(result[0]).to.not.have.property('executedByUser');
      expect(warnSpy).to.have.been.calledOnceWith(
        `Could not enrich fixes with user names: ${errorMessage}`,
      );
    });

    it('deduplicates IMS lookups when multiple fixes share the same executedBy', async () => {
      const mockImsClient = {
        getImsAdminProfile: sandbox.stub().resolves({
          first_name: 'John',
          last_name: 'Doe',
          email: 'john.doe@example.com',
        }),
      };
      fixesController = new FixesController(
        { dataAccess, log, imsClient: mockImsClient },
        accessControlUtil,
      );

      const [fixEntity1, fixEntity2] = await Promise.all([
        fixEntityCollection.create({
          type: Suggestion.TYPES.CONTENT_UPDATE,
          opportunityId,
          executedBy: testExternalUserId,
          changeDetails: { arbitrary: 'value 1' },
        }),
        fixEntityCollection.create({
          type: Suggestion.TYPES.REDIRECT_UPDATE,
          opportunityId,
          executedBy: testExternalUserId,
          changeDetails: { arbitrary: 'value 2' },
        }),
      ]);
      fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
        .withArgs(opportunityId)
        .resolves([
          { fixEntity: fixEntity1, suggestions: [] },
          { fixEntity: fixEntity2, suggestions: [] },
        ]);

      const response = await fixesController.getAllForOpportunity(requestContext);

      expect(response).includes({ status: 200 });
      const result = await response.json();
      expect(result).to.have.lengthOf(2);
      expect(result[0]).to.have.property('executedByUser');
      expect(result[1]).to.have.property('executedByUser');
      // Both fixes share the same executedBy — the IMS API must be called only once.
      expect(mockImsClient.getImsAdminProfile).to.have.been.calledOnce;
    });

    it('responds 404 if the fix does not belong to the given opportunity', async () => {
      const fixEntity = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId: 'wrong-opportunity-id',
      });
      fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
        .withArgs(opportunityId)
        .resolves([{ fixEntity, suggestions: [] }]);

      const response = await fixesController.getAllForOpportunity(requestContext);
      expect(response).includes({ status: 404 });
      expect(await response.json()).deep.equals({
        message: 'Opportunity not found',
      });
    });

    it('responds 404 if the opportunity does not belong to the given site', async () => {
      const fixEntity = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
      });
      fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
        .withArgs(opportunityId)
        .resolves([{ fixEntity, suggestions: [] }]);
      opportunityGetStub.callsFake((data) => ({
        go: async () => ({ data: { ...data, siteId: 'wrong-site-id' } }),
      }));

      const response = await fixesController.getAllForOpportunity(requestContext);
      expect(response).includes({ status: 404 });
      expect(await response.json()).deep.equals({
        message: 'Opportunity not found',
      });
    });

    it('returns empty array when no fixes exist for the opportunity', async () => {
      fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
        .withArgs(opportunityId)
        .resolves([]);

      const response = await fixesController.getAllForOpportunity(requestContext);
      expect(response).includes({ status: 200 });
      expect(await response.json()).deep.equals([]);
    });

    it('responds 404 if the opportunity belongs to another site even when no fixes exist', async () => {
      fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
        .withArgs(opportunityId)
        .resolves([]);
      opportunityGetStub.callsFake((data) => ({
        go: async () => ({ data: { ...data, siteId: 'wrong-site-id' } }),
      }));

      const response = await fixesController.getAllForOpportunity(requestContext);
      expect(response).includes({ status: 404 });
      expect(await response.json()).deep.equals({
        message: 'Opportunity not found',
      });
    });

    it('responds 400 if the site ID parameter is not a uuid', async () => {
      requestContext.params.siteId = 'not-a-uuid';
      const response = await fixesController.getAllForOpportunity(requestContext);
      expect(response).includes({ status: 400 });
    });

    it('responds 400 if the opportunity ID parameter is not a uuid', async () => {
      requestContext.params.opportunityId = 'not-a-uuid';
      const response = await fixesController.getAllForOpportunity(requestContext);
      expect(response).includes({ status: 400 });
    });

    describe('with fixEntityCreatedDate parameter', () => {
      // YYYY-MM-DD date string — matches what the UI accordion key uses
      const fixCreatedDateStr = '2025-05-19';
      // A timestamp on that UTC date — simulates executedAt being set after creation
      const executedAtOnDate = '2025-05-19T14:30:00.000Z';
      // A timestamp on a DIFFERENT date — should NOT be returned for the above key
      const executedAtOtherDate = '2025-05-18T22:00:00.000Z';

      beforeEach(() => {
        requestContext.data = { fixCreatedDate: fixCreatedDateStr };
      });

      it('can get all fixes with suggestions by created date (filters by executedAt)', async () => {
        const suggestion1 = await suggestionCollection.create({
          opportunityId,
          type: Suggestion.TYPES.CONTENT_UPDATE,
        });
        const suggestion2 = await suggestionCollection.create({
          opportunityId,
          type: Suggestion.TYPES.REDIRECT_UPDATE,
        });

        const fixEntity = await fixEntityCollection.create({
          type: Suggestion.TYPES.CONTENT_UPDATE,
          opportunityId,
          changeDetails: { arbitrary: 'value 1' },
          executedAt: executedAtOnDate,
          deployedAt: executedAtOnDate,
        });

        fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
          .withArgs(opportunityId)
          .resolves([{ fixEntity, suggestions: [suggestion1, suggestion2] }]);

        const response = await fixesController.getAllForOpportunity(requestContext);

        expect(response).includes({ status: 200 });
        const result = await response.json();
        expect(result).to.have.lengthOf(1);
        expect(result[0]).to.include({
          id: fixEntity.getId(),
          opportunityId,
          type: Suggestion.TYPES.CONTENT_UPDATE,
        });
        expect(result[0].suggestions).to.have.lengthOf(2);
        expect(result[0].suggestions[0].id).to.equal(suggestion1.getId());
        expect(result[0].suggestions[1].id).to.equal(suggestion2.getId());
      });

      it('hydrates executedByUser via IMS admin profile in the date-filtered branch', async () => {
        const mockImsClient = {
          getImsAdminProfile: sandbox.stub().resolves({
            first_name: 'John',
            last_name: 'Doe',
            email: 'john.doe@example.com',
          }),
        };
        fixesController = new FixesController(
          { dataAccess, log, imsClient: mockImsClient },
          accessControlUtil,
        );

        const fixEntity = await fixEntityCollection.create({
          type: Suggestion.TYPES.CONTENT_UPDATE,
          opportunityId,
          executedBy: testExternalUserId,
          changeDetails: { arbitrary: 'value 1' },
          executedAt: executedAtOnDate,
          deployedAt: executedAtOnDate,
        });
        fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
          .withArgs(opportunityId)
          .resolves([{ fixEntity, suggestions: [] }]);

        const response = await fixesController.getAllForOpportunity(requestContext);

        expect(response).includes({ status: 200 });
        const result = await response.json();
        expect(result[0]).to.have.property('executedByUser');
        expect(result[0].executedByUser).to.deep.equal({
          firstName: 'John',
          lastName: 'Doe',
          email: 'john.doe@example.com',
        });
        expect(mockImsClient.getImsAdminProfile).to.have.been.calledOnceWith(testExternalUserId);
      });

      it('filters out fixes whose executedAt ?? createdAt does not match the date', async () => {
        const fixOnDate = await fixEntityCollection.create({
          type: Suggestion.TYPES.CONTENT_UPDATE,
          opportunityId,
          executedAt: executedAtOnDate,
          deployedAt: executedAtOnDate,
        });
        const fixOtherDate = await fixEntityCollection.create({
          type: Suggestion.TYPES.REDIRECT_UPDATE,
          opportunityId,
          executedAt: executedAtOtherDate,
          deployedAt: executedAtOtherDate,
        });

        fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
          .withArgs(opportunityId)
          .resolves([
            { fixEntity: fixOnDate, suggestions: [] },
            { fixEntity: fixOtherDate, suggestions: [] },
          ]);

        const response = await fixesController.getAllForOpportunity(requestContext);
        expect(response).includes({ status: 200 });
        const result = await response.json();
        expect(result).to.have.lengthOf(1);
        expect(result[0].id).to.equal(fixOnDate.getId());
      });

      it('returns empty array when no fixes found for the given created date', async () => {
        fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
          .withArgs(opportunityId)
          .resolves([]);

        const response = await fixesController.getAllForOpportunity(requestContext);

        expect(response).includes({ status: 200 });
        const result = await response.json();
        expect(result).to.deep.equal([]);
      });

      it('responds 404 if the fix does not belong to the given opportunity', async () => {
        const fixEntity = await fixEntityCollection.create({
          type: Suggestion.TYPES.CONTENT_UPDATE,
          opportunityId: 'wrong-opportunity-id',
          executedAt: executedAtOnDate,
          deployedAt: executedAtOnDate,
        });

        fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
          .withArgs(opportunityId)
          .resolves([
            {
              fixEntity,
              suggestions: [],
            },
          ]);

        const response = await fixesController.getAllForOpportunity(requestContext);
        expect(response).includes({ status: 404 });
        expect(await response.json()).deep.equals({
          message: 'Opportunity not found',
        });
      });

      it('responds 404 if the opportunity does not belong to the given site', async () => {
        const fixEntity = await fixEntityCollection.create({
          type: Suggestion.TYPES.CONTENT_UPDATE,
          opportunityId,
          executedAt: executedAtOnDate,
          deployedAt: executedAtOnDate,
        });

        fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
          .withArgs(opportunityId)
          .resolves([{ fixEntity, suggestions: [] }]);

        opportunityGetStub.callsFake((data) => ({
          go: async () => ({ data: { ...data, siteId: 'wrong-site-id' } }),
        }));

        const response = await fixesController.getAllForOpportunity(requestContext);
        expect(response).includes({ status: 404 });
        expect(await response.json()).deep.equals({
          message: 'Opportunity not found',
        });
      });

      it('can get multiple fixes with their suggestions by created date', async () => {
        const suggestion1 = await suggestionCollection.create({
          opportunityId,
          type: Suggestion.TYPES.CONTENT_UPDATE,
        });
        const suggestion2 = await suggestionCollection.create({
          opportunityId,
          type: Suggestion.TYPES.REDIRECT_UPDATE,
        });
        const suggestion3 = await suggestionCollection.create({
          opportunityId,
          type: Suggestion.TYPES.METADATA_UPDATE,
        });

        const fixEntity1 = await fixEntityCollection.create({
          type: Suggestion.TYPES.CONTENT_UPDATE,
          opportunityId,
          changeDetails: { arbitrary: 'value 1' },
          executedAt: executedAtOnDate,
          deployedAt: executedAtOnDate,
        });

        const fixEntity2 = await fixEntityCollection.create({
          type: Suggestion.TYPES.REDIRECT_UPDATE,
          opportunityId,
          changeDetails: { arbitrary: 'value 2' },
          executedAt: executedAtOnDate,
          deployedAt: executedAtOnDate,
        });

        fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
          .withArgs(opportunityId)
          .resolves([
            { fixEntity: fixEntity1, suggestions: [suggestion1, suggestion2] },
            { fixEntity: fixEntity2, suggestions: [suggestion3] },
          ]);

        const response = await fixesController.getAllForOpportunity(requestContext);

        expect(response).includes({ status: 200 });
        const result = await response.json();
        expect(result).to.have.lengthOf(2);

        expect(result[0]).to.include({
          id: fixEntity1.getId(),
          opportunityId,
          type: Suggestion.TYPES.CONTENT_UPDATE,
        });
        expect(result[0].suggestions).to.have.lengthOf(2);

        expect(result[1]).to.include({
          id: fixEntity2.getId(),
          opportunityId,
          type: Suggestion.TYPES.REDIRECT_UPDATE,
        });
        expect(result[1].suggestions).to.have.lengthOf(1);
      });

      it('handles fixes with no suggestions when querying by created date', async () => {
        const fixEntity = await fixEntityCollection.create({
          type: Suggestion.TYPES.CONTENT_UPDATE,
          opportunityId,
          changeDetails: { arbitrary: 'value 1' },
          executedAt: executedAtOnDate,
          deployedAt: executedAtOnDate,
        });

        fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
          .withArgs(opportunityId)
          .resolves([{ fixEntity, suggestions: [] }]);

        const response = await fixesController.getAllForOpportunity(requestContext);

        expect(response).includes({ status: 200 });
        const result = await response.json();
        expect(result).to.have.lengthOf(1);
        expect(result[0]).to.include({
          id: fixEntity.getId(),
          opportunityId,
          type: Suggestion.TYPES.CONTENT_UPDATE,
        });
        expect(result[0].suggestions).to.have.lengthOf(0);
      });

      // Regression guard: the original bug manifested when executedAt is null
      // at fix-creation time. The junction table was populated with createdAt,
      // but once executedAt was set the key no longer matched. The filter must
      // use executedAt ?? createdAt so newly-created fixes (executedAt=null)
      // still match on createdAt.
      it('returns fix when executedAt is null but createdAt matches the requested date', async () => {
        const fixEntity = await fixEntityCollection.create({
          type: Suggestion.TYPES.CONTENT_UPDATE,
          opportunityId,
        });
        // Simulate executedAt=null (not yet deployed) with createdAt on target date
        sandbox.stub(fixEntity, 'getExecutedAt').returns(null);
        sandbox.stub(fixEntity, 'getDeployedAt').returns(null);
        sandbox.stub(fixEntity, 'getCreatedAt').returns(executedAtOnDate);

        fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
          .withArgs(opportunityId)
          .resolves([{ fixEntity, suggestions: [] }]);

        const response = await fixesController.getAllForOpportunity(requestContext);
        expect(response).includes({ status: 200 });
        const result = await response.json();
        expect(result).to.have.lengthOf(1);
        expect(result[0].id).to.equal(fixEntity.getId());
      });

      it('filters out fix when executedAt is null and createdAt does not match the requested date', async () => {
        const fixEntity = await fixEntityCollection.create({
          type: Suggestion.TYPES.CONTENT_UPDATE,
          opportunityId,
        });
        // Simulate executedAt=null with createdAt on a DIFFERENT date
        sandbox.stub(fixEntity, 'getExecutedAt').returns(null);
        sandbox.stub(fixEntity, 'getDeployedAt').returns(null);
        sandbox.stub(fixEntity, 'getCreatedAt').returns(executedAtOtherDate);

        fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
          .withArgs(opportunityId)
          .resolves([{ fixEntity, suggestions: [] }]);

        const response = await fixesController.getAllForOpportunity(requestContext);
        expect(response).includes({ status: 200 });
        const result = await response.json();
        expect(result).to.deep.equal([]);
      });

      it('skips fix with malformed timestamp instead of throwing', async () => {
        const fixEntity = await fixEntityCollection.create({
          type: Suggestion.TYPES.CONTENT_UPDATE,
          opportunityId,
        });
        sandbox.stub(fixEntity, 'getExecutedAt').returns('not-a-valid-date');
        sandbox.stub(fixEntity, 'getDeployedAt').returns('not-a-valid-date');
        sandbox.stub(fixEntity, 'getCreatedAt').returns('also-garbage');

        fixEntityCollection.getAllFixesWithSuggestionsByOpportunityId
          .withArgs(opportunityId)
          .resolves([{ fixEntity, suggestions: [] }]);

        // Should return 200 and skip the malformed fix rather than 500
        const response = await fixesController.getAllForOpportunity(requestContext);
        expect(response).includes({ status: 200 });
        const result = await response.json();
        expect(result).to.deep.equal([]);
      });
    });
  });

  describe('Fixes for a site', () => {
    const opportunityId2 = 'b4e3f2fa-6f5c-4e6b-8c7d-0c7b5a2f1a2f';

    beforeEach(() => {
      sandbox.stub(fixEntityCollection, 'allByOpportunityIds');
      sandbox.stub(dataAccess.Opportunity, 'allBySiteId');
      requestContext = { params: { siteId } };
    });

    it('responds 400 for an invalid site ID', async () => {
      requestContext.params.siteId = 'not-a-uuid';
      const response = await fixesController.getAllForSite(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'Site ID required' });
    });

    it('responds 403 if the request does not have authorization/access', async () => {
      accessControlUtil.hasAccess.resolves(false);
      const response = await fixesController.getAllForSite(requestContext);
      expect(response).includes({ status: 403 });
      expect(await response.json()).deep.equals({
        message: 'Only users belonging to the organization may access fix entities.',
      });
    });

    it('responds 400 for non-underscore locale format', async () => {
      dataAccess.Opportunity.allBySiteId.resolves([]);
      requestContext.data = { locale: 'en-US' };
      const response = await fixesController.getAllForSite(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'Invalid locale format' });
    });

    it('returns an empty array without querying fixes when the site has no opportunities', async () => {
      dataAccess.Opportunity.allBySiteId.resolves([]);
      const response = await fixesController.getAllForSite(requestContext);
      expect(response).includes({ status: 200 });
      expect(await response.json()).deep.equals([]);
      expect(fixEntityCollection.allByOpportunityIds).to.not.have.been.called;
    });

    it('aggregates fixes across every opportunity for the site', async () => {
      const fixEntities = await Promise.all([
        fixEntityCollection.create({
          type: Suggestion.TYPES.CONTENT_UPDATE,
          opportunityId,
          changeDetails: { arbitrary: 'value 1' },
        }),
        fixEntityCollection.create({
          type: Suggestion.TYPES.REDIRECT_UPDATE,
          opportunityId: opportunityId2,
          changeDetails: { arbitrary: 'value 2' },
        }),
      ]);
      dataAccess.Opportunity.allBySiteId.resolves([
        { getId: () => opportunityId },
        { getId: () => opportunityId2 },
      ]);
      fixEntityCollection.allByOpportunityIds
        .withArgs([opportunityId, opportunityId2])
        .resolves(fixEntities);

      const response = await fixesController.getAllForSite(requestContext);

      expect(response).includes({ status: 200 });
      expect(await response.json()).deep.equals(fixEntities.map((fix) => FixDto.toJSON(fix)));
    });

    it('narrows opportunities by the caller\'s permitted composite types (D4)', async () => {
      const securityFix = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        changeDetails: { arbitrary: 'sec' },
      });
      // Two opportunity types on the site; caller is scoped to 'security' only.
      dataAccess.Opportunity.allBySiteId.resolves([
        { getId: () => opportunityId, getType: () => 'security' },
        { getId: () => opportunityId2, getType: () => 'meta-tags' },
      ]);
      fixEntityCollection.allByOpportunityIds
        .withArgs([opportunityId])
        .resolves([securityFix]);

      requestContext.attributes = { facsComposite: { values: ['security'] } };
      const response = await fixesController.getAllForSite(requestContext);

      expect(response).includes({ status: 200 });
      expect(await response.json()).deep.equals([FixDto.toJSON(securityFix)]);
      // The non-permitted (meta-tags) opportunity id is never queried for fixes.
      expect(fixEntityCollection.allByOpportunityIds)
        .to.have.been.calledOnceWithExactly([opportunityId]);
    });

    it('filters aggregated fixes by status in-memory', async () => {
      const pendingFix = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        changeDetails: { arbitrary: 'value 1' },
      });
      const failedFix = await fixEntityCollection.create({
        type: Suggestion.TYPES.REDIRECT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.FAILED,
        changeDetails: { arbitrary: 'value 2' },
      });
      dataAccess.Opportunity.allBySiteId.resolves([{ getId: () => opportunityId }]);
      fixEntityCollection.allByOpportunityIds.resolves([pendingFix, failedFix]);

      requestContext.data = { status: FixEntity.STATUSES.FAILED };
      const response = await fixesController.getAllForSite(requestContext);

      expect(response).includes({ status: 200 });
      const result = await response.json();
      expect(result).to.deep.equal([FixDto.toJSON(failedFix)]);
    });

    it('responds 400 for an invalid status value', async () => {
      dataAccess.Opportunity.allBySiteId.resolves([{ getId: () => opportunityId }]);
      requestContext.data = { status: 'NOT_A_REAL_STATUS' };

      const response = await fixesController.getAllForSite(requestContext);

      expect(response).includes({ status: 400 });
      expect(fixEntityCollection.allByOpportunityIds).to.not.have.been.called;
    });

    it('responds 400 for a non-positive limit', async () => {
      dataAccess.Opportunity.allBySiteId.resolves([{ getId: () => opportunityId }]);
      requestContext.data = { limit: '0' };

      const response = await fixesController.getAllForSite(requestContext);

      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'limit must be a positive integer' });
    });

    it('responds 400 for a non-integer limit', async () => {
      dataAccess.Opportunity.allBySiteId.resolves([{ getId: () => opportunityId }]);
      requestContext.data = { limit: 'not-a-number' };

      const response = await fixesController.getAllForSite(requestContext);

      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'limit must be a positive integer' });
    });

    it('caps the aggregated result set at the effective limit', async () => {
      const fixEntities = await Promise.all([
        fixEntityCollection.create({
          type: Suggestion.TYPES.CONTENT_UPDATE,
          opportunityId,
          changeDetails: { arbitrary: 'value 1' },
        }),
        fixEntityCollection.create({
          type: Suggestion.TYPES.REDIRECT_UPDATE,
          opportunityId,
          changeDetails: { arbitrary: 'value 2' },
        }),
      ]);
      dataAccess.Opportunity.allBySiteId.resolves([{ getId: () => opportunityId }]);
      fixEntityCollection.allByOpportunityIds.resolves(fixEntities);

      requestContext.data = { limit: '1' };
      const response = await fixesController.getAllForSite(requestContext);

      expect(response).includes({ status: 200 });
      const result = await response.json();
      expect(result).to.deep.equal([FixDto.toJSON(fixEntities[0])]);
    });

    it('clamps a limit above the maximum down to the maximum', async () => {
      dataAccess.Opportunity.allBySiteId.resolves([{ getId: () => opportunityId }]);
      fixEntityCollection.allByOpportunityIds.resolves([]);

      requestContext.data = { limit: '999999' };
      const response = await fixesController.getAllForSite(requestContext);

      expect(response).includes({ status: 200 });
      expect(await response.json()).deep.equals([]);
    });
  });

  describe('Deployed opportunities for a site', () => {
    const opportunityId2 = 'b4e3f2fa-6f5c-4e6b-8c7d-0c7b5a2f1a2f';
    const oppStub = (id, title, type = 'faq', tags = ['isElmo']) => ({
      getId: () => id,
      getTitle: () => title,
      getType: () => type,
      getTags: () => tags,
    });

    beforeEach(() => {
      sandbox.stub(fixEntityCollection, 'allByOpportunityIds');
      sandbox.stub(dataAccess.Opportunity, 'allBySiteId');
      requestContext = { params: { siteId } };
    });

    it('responds 400 for an invalid site ID', async () => {
      requestContext.params.siteId = 'not-a-uuid';
      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      expect(response).includes({ status: 400 });
    });

    it('responds 403 if the request does not have access', async () => {
      accessControlUtil.hasAccess.resolves(false);
      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      expect(response).includes({ status: 403 });
    });

    it('responds 400 for an invalid from date', async () => {
      dataAccess.Opportunity.allBySiteId.resolves([oppStub(opportunityId, 'A')]);
      requestContext.data = { from: '2026-13-45' };
      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'from must be a valid date (YYYY-MM-DD)' });
    });

    it('responds 400 for a non-YMD from value', async () => {
      dataAccess.Opportunity.allBySiteId.resolves([oppStub(opportunityId, 'A')]);
      requestContext.data = { from: '2026-08-01T00:00:00.000Z' };
      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'from must be a valid date (YYYY-MM-DD)' });
    });

    it('responds 400 for an invalid to date', async () => {
      dataAccess.Opportunity.allBySiteId.resolves([oppStub(opportunityId, 'A')]);
      requestContext.data = { to: 'not-a-date' };
      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'to must be a valid date (YYYY-MM-DD)' });
    });

    it('responds 400 for an inverted window (from after to)', async () => {
      dataAccess.Opportunity.allBySiteId.resolves([oppStub(opportunityId, 'A')]);
      requestContext.data = { from: '2026-09-01', to: '2026-08-01' };
      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'from must not be after to' });
      expect(fixEntityCollection.allByOpportunityIds).to.not.have.been.called;
    });

    it('responds 400 for an invalid includeEdge value', async () => {
      dataAccess.Opportunity.allBySiteId.resolves([oppStub(opportunityId, 'A')]);
      requestContext.data = { includeEdge: 'yes' };
      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'includeEdge must be true or false' });
      expect(fixEntityCollection.allByOpportunityIds).to.not.have.been.called;
    });

    it('returns [] without querying fixes when the site has no opportunities', async () => {
      dataAccess.Opportunity.allBySiteId.resolves([]);
      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      expect(response).includes({ status: 200 });
      expect(await response.json()).deep.equals([]);
      expect(fixEntityCollection.allByOpportunityIds).to.not.have.been.called;
    });

    it('groups deployed/published fixes by date with opportunity titles', async () => {
      const a = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.DEPLOYED,
        changeDetails: { file: '/a' },
        deployedAt: '2026-08-15T10:00:00.000Z',
      });
      const b = await fixEntityCollection.create({
        type: Suggestion.TYPES.REDIRECT_UPDATE,
        opportunityId: opportunityId2,
        status: FixEntity.STATUSES.PUBLISHED,
        changeDetails: { file: '/b' },
        deployedAt: '2026-08-15T14:00:00.000Z',
      });
      const c = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.DEPLOYED,
        changeDetails: { file: '/c' },
        deployedAt: '2026-08-20T09:00:00.000Z',
      });
      dataAccess.Opportunity.allBySiteId.resolves([
        oppStub(opportunityId, 'Hero readability'),
        oppStub(opportunityId2, 'Footer links'),
      ]);
      fixEntityCollection.allByOpportunityIds.resolves([a, b, c]);

      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      expect(response).includes({ status: 200 });
      const body = await response.json();
      expect(body).to.be.an('array').with.lengthOf(2);
      expect(body[0].date).to.equal('2026-08-15');
      expect(body[0].deployments).to.have.lengthOf(2);
      expect(body[1].date).to.equal('2026-08-20');
      expect(body[1].deployments).to.have.lengthOf(1);

      const first = body[0].deployments[0];
      expect(first).to.include({
        opportunityId,
        opportunityTitle: 'Hero readability',
        type: Suggestion.TYPES.CONTENT_UPDATE,
        status: FixEntity.STATUSES.DEPLOYED,
        fixId: a.getId(),
        deployedAt: '2026-08-15T10:00:00.000Z',
      });
      expect(first.changeDetails).to.deep.equal({ file: '/a' });
      expect(suggestionCollection.all).to.not.have.been.called;
    });

    it('includes batched edge deployments when requested', async () => {
      const deployedAt = Date.parse('2026-09-18T17:35:01.730Z');
      const edgeSuggestions = await Promise.all([
        suggestionCollection.create({
          suggestionId: '0a111111-1111-4111-b111-111111111111',
          opportunityId,
          type: Suggestion.TYPES.CONTENT_UPDATE,
          data: {
            url: 'https://example.com/d',
            edgeDeployed: deployedAt,
            item: { question: 'Question D?', answer: 'Answer D.' },
          },
        }),
        suggestionCollection.create({
          suggestionId: '0a222222-2222-4222-a222-222222222222',
          opportunityId,
          type: Suggestion.TYPES.CONTENT_UPDATE,
          data: {
            url: 'https://example.com/b',
            edgeDeployed: deployedAt,
            item: { question: 'Question B?', answer: 'Answer B.' },
          },
        }),
        suggestionCollection.create({
          suggestionId: '0a333333-3333-4333-b333-333333333333',
          opportunityId,
          type: Suggestion.TYPES.CONTENT_UPDATE,
          data: {
            url: 'https://example.com/a',
            edgeDeployed: deployedAt,
            item: { question: 'Question A?', answer: 'Answer A.' },
          },
        }),
        suggestionCollection.create({
          suggestionId: '0a444444-4444-4444-a444-444444444444',
          opportunityId,
          type: Suggestion.TYPES.CONTENT_UPDATE,
          data: {
            url: 'https://example.com/c',
            edgeDeployed: deployedAt,
            item: { question: 'Question C?', answer: 'Answer C.' },
          },
        }),
      ]);
      dataAccess.Opportunity.allBySiteId.resolves([
        oppStub(opportunityId, 'Add relevant FAQs', 'faq'),
      ]);
      fixEntityCollection.allByOpportunityIds.resolves([]);
      suggestionCollection.all.resolves(edgeSuggestions);
      requestContext.data = {
        includeEdge: 'true',
        from: '2026-09-18',
        to: '2026-09-18',
      };

      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      const body = await response.json();

      expect(body).to.have.lengthOf(1);
      expect(body[0].date).to.equal('2026-09-18');
      expect(body[0].deployments).to.have.lengthOf(1);
      expect(body[0].deployments[0]).to.include({
        source: 'edge',
        status: 'EDGE_DEPLOYED',
        opportunityId,
        opportunityTitle: 'Add relevant FAQs',
        opportunityType: 'faq',
        affectedCount: 4,
        affectedUrlCount: 4,
      });
      expect(body[0].deployments[0].examples.map((item) => item.url)).to.deep.equal([
        'https://example.com/a',
        'https://example.com/b',
        'https://example.com/c',
      ]);
    });

    it('uses publishedAt as the enhanced timeline date while preserving deployedAt', async () => {
      const fix = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.PUBLISHED,
        deployedAt: '2026-08-15T10:00:00.000Z',
        publishedAt: '2026-09-10T12:00:00.000Z',
      });
      dataAccess.Opportunity.allBySiteId.resolves([
        oppStub(opportunityId, 'Hero readability', 'readability'),
      ]);
      fixEntityCollection.allByOpportunityIds.resolves([fix]);
      suggestionCollection.all.resolves([]);
      requestContext.data = {
        includeEdge: true,
        from: '2026-09-01',
        to: '2026-09-30',
      };

      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      const body = await response.json();

      expect(body).to.have.lengthOf(1);
      expect(body[0].date).to.equal('2026-09-10');
      expect(body[0].deployments[0]).to.include({
        source: 'fix',
        eventId: `fix:${fix.getId()}`,
        eventAt: '2026-09-10T12:00:00.000Z',
        deployedAt: '2026-08-15T10:00:00.000Z',
        publishedAt: '2026-09-10T12:00:00.000Z',
        opportunityType: 'readability',
      });
    });

    it('limits the combined enhanced timeline after edge batching', async () => {
      const olderFix = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.DEPLOYED,
        deployedAt: '2026-09-10T10:00:00.000Z',
      });
      const edgeSuggestion = await suggestionCollection.create({
        suggestionId: '0a555555-5555-4555-9555-555555555555',
        opportunityId,
        type: Suggestion.TYPES.CONTENT_UPDATE,
        data: {
          url: 'https://example.com/newer',
          edgeDeployed: Date.parse('2026-09-20T10:00:00.000Z'),
        },
      });
      dataAccess.Opportunity.allBySiteId.resolves([
        oppStub(opportunityId, 'A', 'faq'),
      ]);
      fixEntityCollection.allByOpportunityIds.resolves([olderFix]);
      suggestionCollection.all.resolves([edgeSuggestion]);
      requestContext.data = { includeEdge: 'true', limit: '1' };

      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      const body = await response.json();

      expect(body).to.have.lengthOf(1);
      expect(body[0].date).to.equal('2026-09-20');
      expect(body[0].deployments[0].source).to.equal('edge');
    });

    describe('suggestion:read gate for S2S consumers', () => {
      const s2sConsumer = { getClientId: () => 'client-1' };
      const createS2SController = (extraLog = {}) => new FixesController(
        { dataAccess, log: { ...log, ...extraLog }, s2sConsumer },
        accessControlUtil,
      );

      beforeEach(() => {
        dataAccess.Opportunity.allBySiteId.resolves([oppStub(opportunityId, 'A', 'faq')]);
        fixEntityCollection.allByOpportunityIds.resolves([]);
        suggestionCollection.all.resolves([]);
        accessControlUtil.hasAdminAccess.returns(false);
      });

      it('responds 403 when an S2S consumer lacks suggestion:read', async () => {
        const info = sandbox.stub();
        fixesController = createS2SController({ info });
        accessControlUtil.hasS2SCapability.resolves({
          allowed: false, reason: 'missing-capability', clientId: 'client-1', consumerId: 'consumer-1',
        });
        requestContext.data = { includeEdge: 'true' };
        requestContext.invocation = { id: 'req-1' };

        const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);

        expect(response).includes({ status: 403 });
        expect(accessControlUtil.hasS2SCapability).to.have.been.calledOnceWith('suggestion:read');
        expect(fixEntityCollection.allByOpportunityIds).to.not.have.been.called;
        expect(suggestionCollection.all).to.not.have.been.called;
        expect(info.firstCall.args[0]).to.include('[acl] Denied').and.include('reason=missing-capability')
          .and.include('requestId=req-1');
      });

      it('returns edge events when an S2S consumer holds suggestion:read', async () => {
        const info = sandbox.stub();
        fixesController = createS2SController({ info });
        accessControlUtil.hasS2SCapability.resolves({ allowed: true, reason: 'granted' });
        requestContext.data = { includeEdge: 'true' };

        const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);

        expect(response).includes({ status: 200 });
        expect(suggestionCollection.all).to.have.been.calledOnce;
        expect(info.firstCall.args[0]).to.include('[s2s]').and.include('clientId=n/a')
          .and.include('requestId=unknown');
      });

      it('does not require suggestion:read for the legacy response', async () => {
        fixesController = createS2SController();
        requestContext.data = {};

        const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);

        expect(response).includes({ status: 200 });
        expect(accessControlUtil.hasS2SCapability).to.not.have.been.called;
      });

      it('lets admins bypass the S2S capability check', async () => {
        fixesController = createS2SController();
        accessControlUtil.hasAdminAccess.returns(true);
        requestContext.data = { includeEdge: 'true' };

        const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);

        expect(response).includes({ status: 200 });
        expect(accessControlUtil.hasS2SCapability).to.not.have.been.called;
      });

      it('does not apply the S2S check to non-S2S callers', async () => {
        requestContext.data = { includeEdge: 'true' };

        const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);

        expect(response).includes({ status: 200 });
        expect(accessControlUtil.hasS2SCapability).to.not.have.been.called;
      });
    });

    it('returns fix events when loading edge suggestions fails', async () => {
      const error = sandbox.stub();
      fixesController = new FixesController(
        { dataAccess, log: { ...log, error } },
        accessControlUtil,
      );
      const fix = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.DEPLOYED,
        deployedAt: '2026-09-10T10:00:00.000Z',
      });
      dataAccess.Opportunity.allBySiteId.resolves([oppStub(opportunityId, 'A', 'faq')]);
      fixEntityCollection.allByOpportunityIds.resolves([fix]);
      suggestionCollection.all.rejects(new Error('boom'));
      requestContext.data = { includeEdge: 'true' };

      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      const body = await response.json();

      expect(response).includes({ status: 200 });
      expect(body).to.have.lengthOf(1);
      expect(body[0].deployments).to.have.lengthOf(1);
      expect(body[0].deployments[0]).to.include({ source: 'fix', fixId: fix.getId() });
      expect(error).to.have.been.calledOnce;
      expect(error.firstCall.args[0]).to.include(siteId).and.include('boom');
    });

    it('anchors PUBLISHED fixes on deployedAt when publishedAt is missing or invalid', async () => {
      const withoutPublishedAt = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.PUBLISHED,
        deployedAt: '2026-08-15T10:00:00.000Z',
      });
      const withInvalidPublishedAt = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.PUBLISHED,
        deployedAt: '2026-08-16T10:00:00.000Z',
      });
      sandbox.stub(withoutPublishedAt, 'getPublishedAt').returns(null);
      sandbox.stub(withInvalidPublishedAt, 'getPublishedAt').returns('not-a-date');
      dataAccess.Opportunity.allBySiteId.resolves([oppStub(opportunityId, 'A', 'faq')]);
      fixEntityCollection.allByOpportunityIds.resolves([
        withoutPublishedAt,
        withInvalidPublishedAt,
      ]);
      suggestionCollection.all.resolves([]);
      requestContext.data = { includeEdge: 'true' };

      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      const body = await response.json();

      expect(body.map((bucket) => bucket.date)).to.deep.equal(['2026-08-15', '2026-08-16']);
      expect(body[0].deployments[0]).to.include({
        eventAt: '2026-08-15T10:00:00.000Z',
        publishedAt: null,
      });
      expect(body[1].deployments[0].eventAt).to.equal('2026-08-16T10:00:00.000Z');
    });

    it('excludes edge events outside the from/to window', async () => {
      const before = await suggestionCollection.create({
        suggestionId: '0a888888-8888-4888-8888-888888888888',
        opportunityId,
        type: Suggestion.TYPES.CONTENT_UPDATE,
        data: { url: 'https://example.com/before', edgeDeployed: Date.parse('2026-08-31T23:59:59.999Z') },
      });
      const inside = await suggestionCollection.create({
        suggestionId: '0a999999-9999-4999-9999-999999999999',
        opportunityId,
        type: Suggestion.TYPES.CONTENT_UPDATE,
        data: { url: 'https://example.com/inside', edgeDeployed: Date.parse('2026-09-15T10:00:00.000Z') },
      });
      const after = await suggestionCollection.create({
        suggestionId: '0aaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',
        opportunityId,
        type: Suggestion.TYPES.CONTENT_UPDATE,
        data: { url: 'https://example.com/after', edgeDeployed: Date.parse('2026-10-01T00:00:00.000Z') },
      });
      dataAccess.Opportunity.allBySiteId.resolves([oppStub(opportunityId, 'A', 'faq')]);
      fixEntityCollection.allByOpportunityIds.resolves([]);
      suggestionCollection.all.resolves([before, inside, after]);
      requestContext.data = { includeEdge: 'true', from: '2026-09-01', to: '2026-09-30' };

      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      const body = await response.json();

      expect(body).to.have.lengthOf(1);
      expect(body[0].deployments).to.have.lengthOf(1);
      expect(body[0].deployments[0].examples[0].url).to.equal('https://example.com/inside');
    });

    it('excludes edge suggestions for opportunities without the isElmo tag', async () => {
      const included = await suggestionCollection.create({
        suggestionId: '0a666666-6666-4666-a666-666666666666',
        opportunityId,
        type: Suggestion.TYPES.CONTENT_UPDATE,
        data: {
          url: 'https://example.com/included',
          edgeDeployed: Date.parse('2026-09-20T10:00:00.000Z'),
        },
      });
      const excluded = await suggestionCollection.create({
        suggestionId: '0a777777-7777-4777-b777-777777777777',
        opportunityId: opportunityId2,
        type: Suggestion.TYPES.CONTENT_UPDATE,
        data: {
          url: 'https://example.com/excluded',
          edgeDeployed: Date.parse('2026-09-20T10:00:00.000Z'),
        },
      });
      dataAccess.Opportunity.allBySiteId.resolves([
        oppStub(opportunityId, 'Included', 'faq', ['isElmo']),
        oppStub(opportunityId2, 'Excluded', 'faq', ['seo']),
      ]);
      fixEntityCollection.allByOpportunityIds.resolves([]);
      suggestionCollection.all.resolves([included, excluded]);
      requestContext.data = { includeEdge: 'true' };

      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      const body = await response.json();

      expect(body).to.have.lengthOf(1);
      expect(body[0].deployments).to.have.lengthOf(1);
      expect(body[0].deployments[0].opportunityId).to.equal(opportunityId);
    });

    it('excludes fixes that are not DEPLOYED or PUBLISHED', async () => {
      const pending = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.PENDING,
        deployedAt: '2026-08-15T10:00:00.000Z',
      });
      const failed = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.FAILED,
        deployedAt: '2026-08-15T10:00:00.000Z',
      });
      dataAccess.Opportunity.allBySiteId.resolves([oppStub(opportunityId, 'A')]);
      fixEntityCollection.allByOpportunityIds.resolves([pending, failed]);

      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      expect(response).includes({ status: 200 });
      expect(await response.json()).deep.equals([]);
    });

    it('filters deploys by a from/to window (both bounds)', async () => {
      const before = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.DEPLOYED,
        deployedAt: '2026-07-01T10:00:00.000Z',
      });
      const inside = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.DEPLOYED,
        deployedAt: '2026-08-15T10:00:00.000Z',
      });
      const after = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.DEPLOYED,
        deployedAt: '2026-10-01T10:00:00.000Z',
      });
      dataAccess.Opportunity.allBySiteId.resolves([oppStub(opportunityId, 'A')]);
      fixEntityCollection.allByOpportunityIds.resolves([before, inside, after]);

      requestContext.data = { from: '2026-08-01', to: '2026-09-01' };
      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      const body = await response.json();
      expect(body).to.have.lengthOf(1);
      expect(body[0].date).to.equal('2026-08-15');
      expect(body[0].deployments[0].fixId).to.equal(inside.getId());
    });

    it('includes a deploy later in the day on the inclusive to bound', async () => {
      const endOfDay = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.DEPLOYED,
        deployedAt: '2026-08-15T14:00:00.000Z',
      });
      dataAccess.Opportunity.allBySiteId.resolves([oppStub(opportunityId, 'A')]);
      fixEntityCollection.allByOpportunityIds.resolves([endOfDay]);

      // `to` is the same calendar day; the end-of-day bound (23:59:59.999Z) must include a
      // 14:00 deploy — a regression to a start-of-day bound would drop it.
      requestContext.data = { from: '2026-08-15', to: '2026-08-15' };
      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      const body = await response.json();
      expect(body).to.have.lengthOf(1);
      expect(body[0].date).to.equal('2026-08-15');
      expect(body[0].deployments[0].fixId).to.equal(endOfDay.getId());
    });

    it('falls back to executedAt and excludes fixes with no anchor', async () => {
      const execOnly = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.DEPLOYED,
        executedAt: '2026-08-15T10:00:00.000Z',
      });
      sandbox.stub(execOnly, 'getDeployedAt').returns(null);
      const undated = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.DEPLOYED,
      });
      sandbox.stub(undated, 'getDeployedAt').returns(null);
      sandbox.stub(undated, 'getExecutedAt').returns(null);
      dataAccess.Opportunity.allBySiteId.resolves([oppStub(opportunityId, 'A')]);
      fixEntityCollection.allByOpportunityIds.resolves([execOnly, undated]);

      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      const body = await response.json();
      expect(body).to.have.lengthOf(1);
      expect(body[0].date).to.equal('2026-08-15');
      expect(body[0].deployments[0].fixId).to.equal(execOnly.getId());
      expect(body[0].deployments[0].deployedAt).to.equal('2026-08-15T10:00:00.000Z');
    });

    it('excludes a fix whose anchor timestamp is unparseable (NaN guard)', async () => {
      const malformed = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.DEPLOYED,
      });
      sandbox.stub(malformed, 'getDeployedAt').returns('not-a-date');
      sandbox.stub(malformed, 'getExecutedAt').returns(null);
      dataAccess.Opportunity.allBySiteId.resolves([oppStub(opportunityId, 'A')]);
      fixEntityCollection.allByOpportunityIds.resolves([malformed]);

      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      expect(response).includes({ status: 200 });
      expect(await response.json()).deep.equals([]);
    });

    it('resolves opportunityTitle to null when the title is unavailable', async () => {
      const fix = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.DEPLOYED,
        deployedAt: '2026-08-15T10:00:00.000Z',
      });
      dataAccess.Opportunity.allBySiteId.resolves([oppStub(opportunityId, null)]);
      fixEntityCollection.allByOpportunityIds.resolves([fix]);

      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      const body = await response.json();
      expect(body[0].deployments[0].opportunityTitle).to.equal(null);
    });

    it('responds 400 for a non-positive limit', async () => {
      dataAccess.Opportunity.allBySiteId.resolves([oppStub(opportunityId, 'A')]);
      requestContext.data = { limit: '0' };
      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'limit must be a positive integer' });
    });

    it('caps to the most recent deploys when limit truncates', async () => {
      const older = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.DEPLOYED,
        deployedAt: '2026-08-10T10:00:00.000Z',
      });
      const newer = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.DEPLOYED,
        deployedAt: '2026-08-20T10:00:00.000Z',
      });
      dataAccess.Opportunity.allBySiteId.resolves([oppStub(opportunityId, 'A')]);
      fixEntityCollection.allByOpportunityIds.resolves([older, newer]);

      requestContext.data = { limit: '1' };
      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      const body = await response.json();
      expect(body).to.have.lengthOf(1);
      expect(body[0].date).to.equal('2026-08-20');
      expect(body[0].deployments[0].fixId).to.equal(newer.getId());
    });

    it("narrows deploys to the caller's permitted composite types (D4)", async () => {
      const securityFix = await fixEntityCollection.create({
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: FixEntity.STATUSES.DEPLOYED,
        deployedAt: '2026-08-15T10:00:00.000Z',
      });
      dataAccess.Opportunity.allBySiteId.resolves([
        { getId: () => opportunityId, getType: () => 'security', getTitle: () => 'Security oppty' },
        { getId: () => opportunityId2, getType: () => 'meta-tags', getTitle: () => 'Meta oppty' },
      ]);
      fixEntityCollection.allByOpportunityIds.withArgs([opportunityId]).resolves([securityFix]);
      requestContext.attributes = { facsComposite: { values: ['security'] } };

      const response = await fixesController.getDeployedOpportunitiesForSite(requestContext);
      expect(response).includes({ status: 200 });
      const body = await response.json();
      expect(body).to.have.lengthOf(1);
      expect(body[0].deployments).to.have.lengthOf(1);
      expect(body[0].deployments[0].fixId).to.equal(securityFix.getId());
      expect(body[0].deployments[0].opportunityTitle).to.equal('Security oppty');
      // The non-permitted (meta-tags) opportunity id is never queried for fixes.
      expect(fixEntityCollection.allByOpportunityIds)
        .to.have.been.calledOnceWithExactly([opportunityId]);
    });
  });

  describe('getting fixes by status', () => {
    beforeEach(() => {
      requestContext.params.status = 'PENDING';
    });

    it('responds 403 if the request does not have authorization/access', async () => {
      accessControlUtil.hasAccess.resolves(false);
      const response = await fixesController.getByStatus(requestContext);
      expect(response).includes({ status: 403 });
      expect(await response.json()).deep.equals({
        message: 'Only users belonging to the organization may access fix entities.',
      });
    });

    it('can get all fixes for an opportunity by status', async () => {
      const fixes = await Promise.all([
        fixEntityCollection.create({
          type: Suggestion.TYPES.CONTENT_UPDATE,
          opportunityId,
          changeDetails: { arbitrary: 'value 1' },
          status: 'PENDING',
        }),
        fixEntityCollection.create({
          type: Suggestion.TYPES.REDIRECT_UPDATE,
          opportunityId,
          changeDetails: { arbitrary: 'value 2' },
          status: 'PENDING',
        }),
      ]);
      fixEntityCollection.allByOpportunityIdAndStatus
        .withArgs(opportunityId, 'PENDING')
        .resolves(fixes);

      const response = await fixesController.getByStatus(requestContext);
      expect(response).includes({ status: 200 });
      expect(await response.json()).deep.equals(fixes.map(FixDto.toJSON));
    });

    it('responds 404 if the fix does not belong to the given opportunity', async () => {
      fixEntityCollection.allByOpportunityIdAndStatus.resolves([
        await fixEntityCollection.create({
          type: Suggestion.TYPES.CONTENT_UPDATE,
          opportunityId: 'wrong-opportunity-id',
          status: 'PENDING',
        }),
      ]);

      const response = await fixesController.getByStatus(requestContext);
      expect(response).includes({ status: 404 });
      expect(await response.json()).deep.equals({
        message: 'Opportunity not found',
      });
    });

    it('responds 404 if the opportunity does not belong to the given site', async () => {
      fixEntityCollection.allByOpportunityIdAndStatus.resolves([]);
      opportunityGetStub.callsFake((data) => ({
        go: async () => ({ data: { ...data, siteId: 'wrong-site-id' } }),
      }));

      const response = await fixesController.getByStatus(requestContext);
      expect(response).includes({ status: 404 });
      expect(await response.json()).deep.equals({
        message: 'Opportunity not found',
      });
    });

    it('responds 400 if the site ID parameter is not a uuid', async () => {
      requestContext.params.siteId = 'not-a-uuid';
      const response = await fixesController.getByStatus(requestContext);
      expect(response).includes({ status: 400 });
    });

    it('responds 400 if the opportunity ID parameter is not a uuid', async () => {
      requestContext.params.opportunityId = 'not-a-uuid';
      const response = await fixesController.getByStatus(requestContext);
      expect(response).includes({ status: 400 });
    });

    it('responds 400 if the request does not provide a status', async () => {
      requestContext.params.status = '';
      const response = await fixesController.getByStatus(requestContext);
      expect(response).includes({ status: 400 });
    });
  });

  describe('get a fix by ID', () => {
    const fixId = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';
    beforeEach(() => {
      requestContext.params.fixId = fixId;
    });

    it('responds 403 if the request does not have authorization/access', async () => {
      accessControlUtil.hasAccess.resolves(false);
      const response = await fixesController.getByID(requestContext);
      expect(response).includes({ status: 403 });
      expect(await response.json()).deep.equals({
        message: 'Only users belonging to the organization may access fix entities.',
      });
    });

    it('can get a fix by ID', async () => {
      const fix = await fixEntityCollection.create({
        fixEntityId: fixId,
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
      });
      fixEntityCollection.findById
        .withArgs(fixId)
        .resolves(fix);

      const response = await fixesController.getByID(requestContext);
      expect(response).includes({ status: 200 });
      expect(await response.json()).deep.equals(FixDto.toJSON(fix));
    });

    it('hydrates executedByUser when imsClient is configured', async () => {
      const mockImsClient = {
        getImsAdminProfile: sandbox.stub().resolves({
          first_name: 'Jane',
          last_name: 'Doe',
          email: 'jane.doe@example.com',
        }),
      };
      fixesController = new FixesController(
        { dataAccess, log, imsClient: mockImsClient },
        accessControlUtil,
      );

      const fix = await fixEntityCollection.create({
        fixEntityId: fixId,
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        executedBy: testExternalUserId,
      });
      fixEntityCollection.findById.withArgs(fixId).resolves(fix);

      const response = await fixesController.getByID(requestContext);
      expect(response).includes({ status: 200 });
      const result = await response.json();
      expect(result).to.have.property('executedByUser');
      expect(result.executedByUser).to.deep.equal({
        firstName: 'Jane',
        lastName: 'Doe',
        email: 'jane.doe@example.com',
      });
      expect(mockImsClient.getImsAdminProfile).to.have.been.calledOnceWith(testExternalUserId);
    });

    it('responds 404 if the fix does not exist', async () => {
      fixEntityCollection.findById
        .withArgs(fixId)
        .resolves(null);

      const response = await fixesController.getByID(requestContext);
      expect(response).includes({ status: 404 });
      expect(await response.json()).deep.equals({ message: 'Fix not found' });
    });

    it('responds 404 if the fix does not belong to the given opportunity', async () => {
      fixEntityCollection.findById
        .withArgs(fixId)
        .resolves(
          await fixEntityCollection.create({
            fixEntityId: fixId,
            type: Suggestion.TYPES.CONTENT_UPDATE,
            opportunityId: 'wrong-opportunity-id',
          }),
        );

      const response = await fixesController.getByID(requestContext);
      expect(response).includes({ status: 404 });
      expect(await response.json()).deep.equals({ message: 'Opportunity not found' });
    });

    it('responds 404 if the opportunity does not belong to the given site', async () => {
      opportunityGetStub.callsFake((data) => ({
        go: async () => ({ data: { ...data, siteId: 'wrong-site-id' } }),
      }));

      const response = await fixesController.getByID(requestContext);
      expect(response).includes({ status: 404 });
      expect(await response.json()).deep.equals({ message: 'Fix not found' });
    });

    it('responds 400 if the site ID parameter is not a uuid', async () => {
      requestContext.params.siteId = 'not-a-uuid';
      const response = await fixesController.getByID(requestContext);
      expect(response).includes({ status: 400 });
    });

    it('responds 400 if the opportunity ID parameter is not a uuid', async () => {
      requestContext.params.opportunityId = 'not-a-uuid';
      const response = await fixesController.getByID(requestContext);
      expect(response).includes({ status: 400 });
    });

    it('responds 400 if the fix ID parameter is not a uuid', async () => {
      requestContext.params.fixId = 'not-a-uuid';
      const response = await fixesController.getByID(requestContext);
      expect(response).includes({ status: 400 });
    });
  });

  describe('get suggestions belonging to a fix', () => {
    const fixId = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';
    beforeEach(async () => {
      requestContext.params.fixId = fixId;

      fixEntityCollection.findById
        .withArgs(fixId)
        .resolves(await fixEntityCollection.create({
          fixEntityId: fixId,
          type: Suggestion.TYPES.CONTENT_UPDATE,
          opportunityId,
        }));
    });

    it('responds 403 if the request does not have authorization/access', async () => {
      accessControlUtil.hasAccess.resolves(false);
      const response = await fixesController.getAllSuggestionsForFix(requestContext);
      expect(response).includes({ status: 403 });
      expect(await response.json()).deep.equals({
        message: 'Only users belonging to the organization may access fix entities.',
      });
    });

    it('can get all suggestions for a fix', async () => {
      const suggestions = await Promise.all([
        suggestionCollection.create({ opportunityId }),
        suggestionCollection.create({ opportunityId }),
      ]);
      // Add getOpportunity method to mock suggestions
      const mockOpportunity = {
        getSiteId: () => siteId,
        getType: () => 'test-opportunity-type',
      };
      suggestions.forEach((s) => {
        s.getOpportunity = () => mockOpportunity;
      });
      suggestionCollection.batchGetByKeys.resolves({
        data: suggestions,
        unprocessed: [],
      });
      fixEntityCollection.getSuggestionsByFixEntityId
        .withArgs(fixId)
        .resolves(suggestions);
      fixEntitySuggestionCollection.allByFixEntityId.resolves(suggestions.map((s) => ({
        getSuggestionId: () => s.getId(),
        getFixEntityId: () => fixId,
      })));
      const response = await fixesController.getAllSuggestionsForFix(requestContext);
      expect(response).includes({ status: 200 });
      expect(await response.json()).deep.equals(
        suggestions.map((s) => SuggestionDto.toJSON(s, 'full', mockOpportunity, null)),
      );
    });

    it('returns 400 for non-underscore locale format on getAllSuggestionsForFix', async () => {
      requestContext.data = { locale: 'fr-FR' };
      const response = await fixesController.getAllSuggestionsForFix(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'Invalid locale format' });
    });

    it('applies locale to suggestion data in getAllSuggestionsForFix', async () => {
      const mockOpportunity = {
        getSiteId: () => siteId,
        getType: () => 'test-opportunity-type',
      };
      const suggestion = await suggestionCollection.create({
        opportunityId,
        data: {
          title: 'English title',
          description: 'English description',
          i18n: {
            fr_fr: { title: 'Titre français', description: 'Description française' },
          },
        },
      });
      suggestion.getOpportunity = () => mockOpportunity;

      suggestionCollection.batchGetByKeys.resolves({
        data: [suggestion],
        unprocessed: [],
      });
      fixEntityCollection.getSuggestionsByFixEntityId
        .withArgs(fixId)
        .resolves([suggestion]);
      fixEntitySuggestionCollection.allByFixEntityId.resolves([{
        getSuggestionId: () => suggestion.getId(),
        getFixEntityId: () => fixId,
      }]);

      requestContext.data = { locale: 'fr_fr' };
      const response = await fixesController.getAllSuggestionsForFix(requestContext);

      expect(response).includes({ status: 200 });
      const result = await response.json();
      expect(result[0].data.title).to.equal('Titre français');
      expect(result[0].data.description).to.equal('Description française');
      expect(result[0].data).to.not.have.property('i18n');
    });

    it('responds 404 if the fix does not exist', async () => {
      fixEntityCollection.findById
        .withArgs(fixId)
        .resolves(null);

      const response = await fixesController.getAllSuggestionsForFix(requestContext);
      expect(response).includes({ status: 404 });
      expect(await response.json()).deep.equals({ message: 'Fix not found' });
    });

    it('responds 404 if the opportunity does not belong to the given site', async () => {
      opportunityGetStub.callsFake((data) => ({
        go: async () => ({ data: { ...data, siteId: 'wrong-site-id' } }),
      }));

      const response = await fixesController.getAllSuggestionsForFix(requestContext);
      expect(response).includes({ status: 404 });
      expect(await response.json()).deep.equals({ message: 'Opportunity not found' });
    });

    it('responds 400 if the site ID parameter is not a uuid', async () => {
      requestContext.params.siteId = 'not-a-uuid';
      const response = await fixesController.getAllSuggestionsForFix(requestContext);
      expect(response).includes({ status: 400 });
    });

    it('responds 400 if the opportunity ID parameter is not a uuid', async () => {
      requestContext.params.opportunityId = 'not-a-uuid';
      const response = await fixesController.getAllSuggestionsForFix(requestContext);
      expect(response).includes({ status: 400 });
    });
  });

  describe('create fixes', () => {
    async function createSuggestion(options) {
      options.opportunityId ??= opportunityId;
      options.status ??= 'PENDING';

      const suggestion = await suggestionCollection.create(options);
      suggestionCollection.findById
        .withArgs(suggestion.getId())
        .resolves(suggestion);

      return suggestion;
    }

    beforeEach(() => {
      requestContext.data = null;

      // Configure the setSuggestionsForFixEntity mock for create fixes tests
      fixEntityCollection.setSuggestionsForFixEntity.resolves({
        createdItems: [],
        errorItems: [],
        removedCount: 0,
      });
    });

    it('responds 403 if the request does not have authorization/access', async () => {
      accessControlUtil.hasAccess.resolves(false);
      const response = await fixesController.createFixes(requestContext);
      expect(response).includes({ status: 403 });
      expect(await response.json()).deep.equals({
        message: 'Only users belonging to the organization may access fix entities.',
      });
    });

    it('can create a single fix', async () => {
      const fixData = { type: 'CONTENT_UPDATE', opportunityId };
      requestContext.data = [fixData];

      const response = await fixesController.createFixes(requestContext);
      expect(response).includes({ status: 207 });

      const { fixes, metadata } = await response.json();
      expect(metadata).deep.equals({ total: 1, success: 1, failed: 0 });
      expect(fixes).have.lengthOf(1);
      expect(fixes[0]).includes({ index: 0, statusCode: 201 });
      expect(fixes[0].fix).includes(fixData);
    });

    it('auto-populates executedBy from the auth profile, ignoring any client-supplied value', async () => {
      requestContext.attributes = {
        authInfo: { getProfile: () => ({ user_id: testExternalUserId }) },
      };
      requestContext.data = [{
        type: 'CONTENT_UPDATE',
        opportunityId,
        executedBy: 'attacker@evil.org',
        changeDetails: { arbitrary: 'value' },
      }];

      const response = await fixesController.createFixes(requestContext);
      expect(response).includes({ status: 207 });

      const { fixes } = await response.json();
      expect(fixes[0].fix.executedBy).to.equal(testExternalUserId);
    });

    it('strips client-supplied executedBy when caller identity cannot be resolved', async () => {
      // No authInfo on context - callerUserId is unresolvable.
      const warnSpy = sandbox.spy();
      fixesController = new FixesController(
        { dataAccess, log: { ...log, warn: warnSpy } },
        accessControlUtil,
      );
      requestContext.attributes = {};
      requestContext.data = [{
        type: 'CONTENT_UPDATE',
        opportunityId,
        executedBy: 'attacker@evil.org',
        changeDetails: { arbitrary: 'value' },
      }];

      const response = await fixesController.createFixes(requestContext);
      expect(response).includes({ status: 207 });

      const { fixes } = await response.json();
      // fakeCreateFix fills the gap with 'test user' since no executedBy was passed to create();
      // the key assertion is that the attacker-supplied value was not forwarded.
      expect(fixes[0].fix.executedBy).to.equal('test user');
      expect(warnSpy).to.have.been.calledOnceWith(
        'createFixes: executedBy intent signal present but caller identity is unresolvable; executedBy will not be set',
      );
    });

    it('falls back to sub claim when user_id is absent', async () => {
      const testSub = 'sub-value@AdobeOrg';
      requestContext.attributes = {
        authInfo: { getProfile: () => ({ sub: testSub }) },
      };
      requestContext.data = [{
        type: 'CONTENT_UPDATE',
        opportunityId,
        changeDetails: { arbitrary: 'value' },
      }];

      const response = await fixesController.createFixes(requestContext);
      expect(response).includes({ status: 207 });

      const { fixes } = await response.json();
      expect(fixes[0].fix.executedBy).to.equal(testSub);
    });

    it('reflects failures of creating a single fix', async () => {
      sandbox.stub(log, 'error'); // silence error logging
      electroService.entities.fixEntity.create
        .returns({ go: () => Promise.reject(new Error('Arbitrary Failure')) });
      requestContext.data = [{ type: 'CONTENT_UPDATE', opportunityId }];

      const response = await fixesController.createFixes(requestContext);
      expect(response).includes({ status: 207 });

      const { fixes, metadata } = await response.json();
      expect(fixes).have.lengthOf(1);
      expect(fixes[0]).deep.equals({ index: 0, message: 'Failed to create', statusCode: 500 });
      expect(metadata).deep.equals({ total: 1, success: 0, failed: 1 });
    });

    it('can create multiple fixes', async () => {
      const fixData = [
        { type: 'CONTENT_UPDATE', opportunityId },
        { type: 'REDIRECT_UPDATE', opportunityId },
        { type: 'METADATA_UPDATE', opportunityId },
      ];
      requestContext.data = fixData;

      const response = await fixesController.createFixes(requestContext);
      expect(response).includes({ status: 207 });

      const { fixes, metadata } = await response.json();
      expect(metadata).deep.equals({ total: 3, success: 3, failed: 0 });
      expect(fixes).have.lengthOf(3);
      for (const idx of [0, 1, 2]) {
        expect(fixes[idx]).includes({ index: idx, statusCode: 201 });
        expect(fixes[idx].fix).includes(fixData[idx]);
      }
    });

    it('reflects failures when creating multiple fixes', async () => {
      sandbox.stub(log, 'error'); // silence error logging
      const fixData = [
        { type: 'CONTENT_UPDATE', opportunityId },
        { type: 'REDIRECT_UPDATE', opportunityId },
        { type: 'CONTENT_UPDATE', opportunityId },
        { type: 'METADATA_UPDATE', opportunityId },
      ];
      requestContext.data = fixData;

      electroService.entities.fixEntity.create
        .withArgs(sinon.match({ type: 'CONTENT_UPDATE' }))
        .returns({ go: () => Promise.reject(new Error('Arbitrary Failure')) });

      const response = await fixesController.createFixes(requestContext);
      expect(response).includes({ status: 207 });

      const { fixes, metadata } = await response.json();
      expect(fixes).have.lengthOf(4);
      expect(metadata).deep.equals({ total: 4, success: 2, failed: 2 });

      for (const idx of [1, 3]) {
        expect(fixes[idx]).includes({ index: idx, statusCode: 201 });
        expect(fixes[idx].fix).includes(fixData[idx]);
      }
      for (const idx of [0, 2]) {
        expect(fixes[idx]).deep.equals({ index: idx, message: 'Failed to create', statusCode: 500 });
      }
    });

    it('responds 400 if the request body is not an array', async () => {
      requestContext.data = { type: 'CONTENT_UPDATE', opportunityId };
      const response = await fixesController.createFixes(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'Request body must be an array' });
    });

    it('responds 400 if there is no request body', async () => {
      requestContext.data = '';
      const response = await fixesController.createFixes(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'No updates provided' });
    });

    it('responds 404 if the opportunity does not belong to the given site', async () => {
      opportunityGetStub.callsFake((data) => ({
        go: async () => ({ data: { ...data, siteId: 'wrong-site-id' } }),
      }));

      const response = await fixesController.createFixes(requestContext);
      expect(response).includes({ status: 404 });
      expect(await response.json()).deep.equals({ message: 'Opportunity not found' });
    });

    it('responds 400 if the site ID parameter is not a uuid', async () => {
      requestContext.params.siteId = 'not-a-uuid';
      const response = await fixesController.createFixes(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'Site ID required' });
    });

    it('responds 400 if the opportunity ID parameter is not a uuid', async () => {
      requestContext.params.opportunityId = 'not-a-uuid';
      const response = await fixesController.createFixes(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'Opportunity ID required' });
    });

    it('can create a fix with suggestion IDs using many-to-many relationship', async () => {
      const suggestions = await Promise.all([
        createSuggestion({ type: 'CONTENT_UPDATE' }),
        createSuggestion({ type: 'REDIRECT_UPDATE' }),
      ]);

      const fixData = {
        type: 'CONTENT_UPDATE',
        opportunityId,
        suggestionIds: suggestions.map((s) => s.getId()),
      };
      requestContext.data = [fixData];

      // Configure the setSuggestionsForFixEntity method for this test
      fixEntityCollection.setSuggestionsForFixEntity.resolves({
        createdItems: suggestions.map((s) => ({
          getSuggestionId: () => s.getId(),
          getFixEntityId: () => 'mock-fix-id',
        })),
        errorItems: [],
        removedCount: 0,
      });

      const response = await fixesController.createFixes(requestContext);
      expect(response).includes({ status: 207 });

      const { fixes, metadata } = await response.json();
      expect(metadata).deep.equals({ total: 1, success: 1, failed: 0 });
      expect(fixes).have.lengthOf(1);
      expect(fixes[0]).includes({ index: 0, statusCode: 201 });
      expect(fixes[0].fix).includes({ type: 'CONTENT_UPDATE', opportunityId });

      // Verify that setSuggestionsForFixEntity was called
      expect(fixEntityCollection.setSuggestionsForFixEntity).to.have.been.calledOnce;
    });

    it('returns the existing fix (200) instead of creating a duplicate when the '
      + 'suggestion already has an active (DEPLOYED) fix (SITES-48951)', async () => {
      const suggestion = await createSuggestion({ type: 'CONTENT_UPDATE', status: 'FIXED' });
      const existingFix = await fixEntityCollection.create({
        type: 'CONTENT_UPDATE',
        opportunityId,
        status: FixEntity.STATUSES.DEPLOYED,
        changeDetails: {
          documentPath: 'https://author-p1-e1.adobeaemcloud.com/editor.html/x.html',
        },
      });
      suggestionCollection.getFixEntitiesBySuggestionId
        .withArgs(suggestion.getId())
        .resolves([existingFix]);

      requestContext.data = [{
        type: 'CONTENT_UPDATE',
        opportunityId,
        origin: FixEntity.ORIGINS.ASO,
        suggestionIds: [suggestion.getId()],
      }];

      const response = await fixesController.createFixes(requestContext);
      expect(response).includes({ status: 207 });

      const { fixes, metadata } = await response.json();
      expect(metadata).deep.equals({ total: 1, success: 1, failed: 0 });
      expect(fixes[0]).includes({ index: 0, statusCode: 200 });
      expect(fixes[0].fix.id).to.equal(existingFix.getId());
      expect(fixes[0].fix.changeDetails).to.have.property('documentPath');
      // No duplicate fix was created / linked.
      expect(fixEntityCollection.setSuggestionsForFixEntity).to.not.have.been.called;
    });

    it('returns the existing fix (200) when the active fix is PUBLISHED '
      + '(not just DEPLOYED) (SITES-48951)', async () => {
      const suggestion = await createSuggestion({ type: 'CONTENT_UPDATE', status: 'FIXED' });
      const existingFix = await fixEntityCollection.create({
        type: 'CONTENT_UPDATE',
        opportunityId,
        status: FixEntity.STATUSES.PUBLISHED,
        changeDetails: {
          documentPath: 'https://author-p1-e1.adobeaemcloud.com/editor.html/x.html',
        },
      });
      suggestionCollection.getFixEntitiesBySuggestionId
        .withArgs(suggestion.getId())
        .resolves([existingFix]);

      requestContext.data = [{
        type: 'CONTENT_UPDATE',
        opportunityId,
        origin: FixEntity.ORIGINS.ASO,
        suggestionIds: [suggestion.getId()],
      }];

      const response = await fixesController.createFixes(requestContext);
      const { fixes, metadata } = await response.json();
      expect(metadata).deep.equals({ total: 1, success: 1, failed: 0 });
      expect(fixes[0]).includes({ index: 0, statusCode: 200 });
      expect(fixes[0].fix.id).to.equal(existingFix.getId());
      expect(fixEntityCollection.setSuggestionsForFixEntity).to.not.have.been.called;
    });

    it('creates the fix only for group members without a current fix when only suggestion '
      + 'A has one — no duplicate for A, no orphaned B (SITES-48951)', async () => {
      const suggestionA = await createSuggestion({ type: 'CONTENT_UPDATE', status: 'FIXED' });
      const suggestionB = await createSuggestion({ type: 'CONTENT_UPDATE' });
      const existingFix = await fixEntityCollection.create({
        type: 'CONTENT_UPDATE',
        opportunityId,
        status: FixEntity.STATUSES.DEPLOYED,
        changeDetails: {
          documentPath: 'https://author-p1-e1.adobeaemcloud.com/editor.html/x.html',
        },
      });
      // A resolves to the active fix; B has none of its own.
      suggestionCollection.getFixEntitiesBySuggestionId
        .withArgs(suggestionA.getId())
        .resolves([existingFix]);
      suggestionCollection.getFixEntitiesBySuggestionId
        .withArgs(suggestionB.getId())
        .resolves([]);

      requestContext.data = [{
        type: 'CONTENT_UPDATE',
        opportunityId,
        origin: FixEntity.ORIGINS.ASO,
        suggestionIds: [suggestionA.getId(), suggestionB.getId()],
      }];

      const response = await fixesController.createFixes(requestContext);
      const { fixes, metadata } = await response.json();
      expect(metadata).deep.equals({ total: 1, success: 1, failed: 0 });
      expect(fixes[0]).includes({ index: 0, statusCode: 201 });
      expect(fixes[0].fix.id).to.not.equal(existingFix.getId());
      // The new fix is linked to B only.
      const [, , linked] = fixEntityCollection.setSuggestionsForFixEntity.firstCall.args;
      expect(linked.map((s) => s.getId())).to.deep.equal([suggestionB.getId()]);
    });

    it('still creates a fix when the suggestion has only terminal '
      + '(ROLLED_BACK) fixes', async () => {
      const suggestion = await createSuggestion({ type: 'CONTENT_UPDATE' });
      const rolledBack = await fixEntityCollection.create({
        type: 'CONTENT_UPDATE',
        opportunityId,
        status: FixEntity.STATUSES.ROLLED_BACK,
      });
      suggestionCollection.getFixEntitiesBySuggestionId
        .withArgs(suggestion.getId())
        .resolves([rolledBack]);

      requestContext.data = [{
        type: 'CONTENT_UPDATE',
        opportunityId,
        origin: FixEntity.ORIGINS.ASO,
        suggestionIds: [suggestion.getId()],
      }];

      const response = await fixesController.createFixes(requestContext);
      const { fixes, metadata } = await response.json();
      expect(metadata).deep.equals({ total: 1, success: 1, failed: 0 });
      expect(fixes[0]).includes({ index: 0, statusCode: 201 });
    });

    it('does NOT dedupe a non-aso (worker) fix even when an active fix exists — '
      + 'so the Mystique SQS worker still gets a 201 (SITES-48951)', async () => {
      const suggestion = await createSuggestion({ type: 'CONTENT_UPDATE' });
      const existingFix = await fixEntityCollection.create({
        type: 'CONTENT_UPDATE',
        opportunityId,
        status: FixEntity.STATUSES.DEPLOYED,
      });
      suggestionCollection.getFixEntitiesBySuggestionId
        .withArgs(suggestion.getId())
        .resolves([existingFix]);

      // origin defaults to 'spacecat' (the Mystique worker path) — not 'aso'.
      requestContext.data = [{
        type: 'CONTENT_UPDATE',
        opportunityId,
        suggestionIds: [suggestion.getId()],
      }];

      const response = await fixesController.createFixes(requestContext);
      const { fixes, metadata } = await response.json();
      expect(metadata).deep.equals({ total: 1, success: 1, failed: 0 });
      expect(fixes[0]).includes({ index: 0, statusCode: 201 });
      // The dedupe lookup is not even consulted for non-aso origin.
      expect(
        suggestionCollection.getFixEntitiesBySuggestionId,
      ).to.not.have.been.called;
    });

    it('does NOT dedupe when the suggestion\'s active fix belongs to a different '
      + 'opportunity — no cross-tenant leak (SITES-48951)', async () => {
      const suggestion = await createSuggestion({ type: 'CONTENT_UPDATE' });
      const foreignFix = await fixEntityCollection.create({
        type: 'CONTENT_UPDATE',
        opportunityId: 'a1111111-1111-4111-8111-111111111111',
        status: FixEntity.STATUSES.DEPLOYED,
        changeDetails: {
          documentPath: 'https://author-other.adobeaemcloud.com/editor.html/secret.html',
        },
      });
      suggestionCollection.getFixEntitiesBySuggestionId
        .withArgs(suggestion.getId())
        .resolves([foreignFix]);

      requestContext.data = [{
        type: 'CONTENT_UPDATE',
        opportunityId,
        origin: FixEntity.ORIGINS.ASO,
        suggestionIds: [suggestion.getId()],
      }];

      const response = await fixesController.createFixes(requestContext);
      const { fixes, metadata } = await response.json();
      expect(metadata).deep.equals({ total: 1, success: 1, failed: 0 });
      // Foreign-opportunity fix is not echoed back; a new fix is created instead.
      expect(fixes[0]).includes({ index: 0, statusCode: 201 });
      expect(fixes[0].fix.id).to.not.equal(foreignFix.getId());
    });

    it('does not dedupe against a non-active (PENDING) fix — the aso create '
      + 'still proceeds (SITES-48951)', async () => {
      const suggestion = await createSuggestion({ type: 'CONTENT_UPDATE' });
      const pendingFix = await fixEntityCollection.create({
        type: 'CONTENT_UPDATE',
        opportunityId,
        status: FixEntity.STATUSES.PENDING,
      });
      suggestionCollection.getFixEntitiesBySuggestionId
        .withArgs(suggestion.getId())
        .resolves([pendingFix]);

      requestContext.data = [{
        type: 'CONTENT_UPDATE',
        opportunityId,
        origin: FixEntity.ORIGINS.ASO,
        suggestionIds: [suggestion.getId()],
      }];

      const response = await fixesController.createFixes(requestContext);
      const { fixes, metadata } = await response.json();
      expect(metadata).deep.equals({ total: 1, success: 1, failed: 0 });
      expect(fixes[0]).includes({ index: 0, statusCode: 201 });
    });

    describe('aso dedupe reuses only a fix of the current revision (SITES-48951)', () => {
      const APPLIED_AT = '2026-09-01T12:00:00.000Z';
      const REDETECTED_AT = '2026-09-04T12:00:00.000Z';
      const later = (iso, ms) => new Date(new Date(iso).getTime() + ms).toISOString();

      const { DEPLOYED, PUBLISHED } = FixEntity.STATUSES;

      async function activeFix({ status = DEPLOYED, createdAt, updatedAt } = {}) {
        const fix = await fixEntityCollection.create({ type: 'CONTENT_UPDATE', opportunityId, status });
        sandbox.stub(fix, 'getCreatedAt').returns(createdAt);
        if (updatedAt) {
          sandbox.stub(fix, 'getUpdatedAt').returns(updatedAt);
        }
        return fix;
      }

      async function suggestionAt(status, updatedAt) {
        const suggestion = await createSuggestion({ type: 'CONTENT_UPDATE', status });
        sandbox.stub(suggestion, 'getUpdatedAt').returns(updatedAt);
        return suggestion;
      }

      function linkFixes(suggestion, fixes) {
        suggestionCollection.getFixEntitiesBySuggestionId
          .withArgs(suggestion.getId())
          .resolves(fixes);
      }

      async function markDeployed(...suggestions) {
        requestContext.data = [{
          type: 'CONTENT_UPDATE',
          opportunityId,
          origin: FixEntity.ORIGINS.ASO,
          suggestionIds: suggestions.map((s) => s.getId()),
        }];
        const response = await fixesController.createFixes(requestContext);
        expect(response).includes({ status: 207 });
        return (await response.json()).fixes[0];
      }

      it('creates a new aso fix (201) for a re-detected suggestion whose old apply fix is still active', async () => {
        // Re-detection reset the suggestion to NEW after the apply; a later write that
        // bumps the old fix's updatedAt must not revive it.
        const suggestion = await suggestionAt('NEW', REDETECTED_AT);
        const oldFix = await activeFix({
          status: PUBLISHED,
          createdAt: APPLIED_AT,
          updatedAt: later(REDETECTED_AT, 3600000),
        });
        linkFixes(suggestion, [oldFix]);

        const result = await markDeployed(suggestion);
        expect(result).includes({ index: 0, statusCode: 201 });
        expect(result.fix.id).to.not.equal(oldFix.getId());
        expect(result.fix.origin).to.equal(FixEntity.ORIGINS.ASO);
        expect(fixEntityCollection.setSuggestionsForFixEntity).to.have.been.calledOnce;
      });

      it('returns the apply fix (200) for a stale-UI mark after /v1/apply, though the FIXED write is newer', async () => {
        const appliedFix = await activeFix({ createdAt: APPLIED_AT, updatedAt: APPLIED_AT });
        const suggestion = await suggestionAt('FIXED', later(APPLIED_AT, 86400000));
        linkFixes(suggestion, [appliedFix]);

        const result = await markDeployed(suggestion);
        expect(result).includes({ index: 0, statusCode: 200 });
        expect(result.fix.id).to.equal(appliedFix.getId());
        expect(fixEntityCollection.setSuggestionsForFixEntity).to.not.have.been.called;
      });

      it('returns the newest active fix for a FIXED suggestion with an old and a new fix', async () => {
        const oldFix = await activeFix({ status: PUBLISHED, createdAt: APPLIED_AT });
        const undated = await activeFix({ createdAt: undefined });
        const manualFix = await activeFix({ createdAt: later(REDETECTED_AT, 300000) });
        const suggestion = await suggestionAt('FIXED', later(REDETECTED_AT, 360000));
        linkFixes(suggestion, [oldFix, undated, manualFix]);

        const result = await markDeployed(suggestion);
        expect(result).includes({ statusCode: 200 });
        expect(result.fix.id).to.equal(manualFix.getId());
      });

      it('returns the earlier mark (200) on a retry after the FIXED status PATCH failed', async () => {
        const suggestion = await suggestionAt('NEW', APPLIED_AT);
        const manualFix = await activeFix({ createdAt: later(APPLIED_AT, 2000) });
        linkFixes(suggestion, [manualFix]);

        const result = await markDeployed(suggestion);
        expect(result).includes({ index: 0, statusCode: 200 });
        expect(result.fix.id).to.equal(manualFix.getId());
        expect(fixEntityCollection.setSuggestionsForFixEntity).to.not.have.been.called;
      });

      it('returns the new mark, not the old fix, on a retry for a re-detected suggestion', async () => {
        const suggestion = await suggestionAt('NEW', REDETECTED_AT);
        const oldFix = await activeFix({ status: PUBLISHED, createdAt: APPLIED_AT });
        const manualFix = await activeFix({ createdAt: later(REDETECTED_AT, 300000) });
        linkFixes(suggestion, [oldFix, manualFix]);

        const result = await markDeployed(suggestion);
        expect(result).includes({ statusCode: 200 });
        expect(result.fix.id).to.equal(manualFix.getId());
      });

      ['DEPLOYED', 'VERIFICATION_FAILED', 'VERIFICATION_ERROR'].forEach((status) => {
        it(`returns the apply fix (200) for a ${status} suggestion though its status write is newer`, async () => {
          // Mystique /v1/apply with post-apply verify: the fix is DEPLOYED first, then the
          // suggestion goes DEPLOYED and gets its verdict; the write stays live and the fix
          // stays DEPLOYED. A stale-tab mark reuses that fix.
          const appliedFix = await activeFix({ createdAt: APPLIED_AT });
          const suggestion = await suggestionAt(status, later(APPLIED_AT, 30000));
          linkFixes(suggestion, [appliedFix]);

          const result = await markDeployed(suggestion);
          expect(result).includes({ statusCode: 200 });
          expect(result.fix.id).to.equal(appliedFix.getId());
          expect(fixEntityCollection.setSuggestionsForFixEntity).to.not.have.been.called;
        });
      });

      it('creates a new aso fix (201) for a REVERTED suggestion whose only active fix predates the re-detection', async () => {
        // The reverted apply's fix is ROLLED_BACK, so it is not active.
        const oldFix = await activeFix({ status: PUBLISHED, createdAt: APPLIED_AT });
        const rolledBack = await activeFix({
          status: FixEntity.STATUSES.ROLLED_BACK,
          createdAt: later(REDETECTED_AT, 300000),
        });
        const suggestion = await suggestionAt('REVERTED', later(REDETECTED_AT, 360000));
        linkFixes(suggestion, [oldFix, rolledBack]);

        const result = await markDeployed(suggestion);
        expect(result).includes({ statusCode: 201 });
        expect(result.fix.id).to.not.equal(oldFix.getId());
      });

      ['APPROVED', 'IN_PROGRESS', 'ERROR', 'SKIPPED', 'REJECTED', 'OUTDATED', 'PENDING_VALIDATION'].forEach((status) => {
        it(`creates a new aso fix (201) for a re-detected suggestion moved to ${status} without a new fix`, async () => {
          const oldFix = await activeFix({ status: PUBLISHED, createdAt: APPLIED_AT });
          const suggestion = await suggestionAt(status, later(REDETECTED_AT, 3600000));
          linkFixes(suggestion, [oldFix]);

          const result = await markDeployed(suggestion);
          expect(result).includes({ statusCode: 201 });
          expect(result.fix.id).to.not.equal(oldFix.getId());
        });
      });

      it('creates a fix (201) when the suggestion has no fix, without reading it for the dedupe', async () => {
        const suggestion = await suggestionAt('NEW', APPLIED_AT);

        const result = await markDeployed(suggestion);
        expect(result).includes({ statusCode: 201 });
        // Only the linking step reads the suggestion.
        expect(suggestionCollection.findById).to.have.been.calledOnceWith(suggestion.getId());
      });

      it('compares Postgres microsecond timestamps at millisecond precision', async () => {
        const suggestion = await suggestionAt('NEW', '2026-09-01T12:00:00.123999+00:00');
        const sameMs = await activeFix({ createdAt: '2026-09-01T12:00:00.123Z' });
        linkFixes(suggestion, [sameMs]);

        const result = await markDeployed(suggestion);
        expect(result).includes({ statusCode: 200 });
        expect(result.fix.id).to.equal(sameMs.getId());
      });

      it('does not dedupe when the suggestion or fix timestamp is missing', async () => {
        const noUpdatedAt = await suggestionAt('NEW', null);
        linkFixes(noUpdatedAt, [await activeFix({ createdAt: APPLIED_AT })]);
        expect(await markDeployed(noUpdatedAt)).includes({ statusCode: 201 });

        const dated = await suggestionAt('NEW', APPLIED_AT);
        linkFixes(dated, [await activeFix({ createdAt: null })]);
        expect(await markDeployed(dated)).includes({ statusCode: 201 });
      });

      it('does not dedupe when the suggestion is missing or belongs to another opportunity', async () => {
        const missing = await suggestionAt('FIXED', APPLIED_AT);
        linkFixes(missing, [await activeFix({ createdAt: APPLIED_AT })]);
        suggestionCollection.findById.withArgs(missing.getId()).resolves(null);
        expect(await markDeployed(missing)).includes({ statusCode: 201 });

        const foreign = await createSuggestion({
          type: 'CONTENT_UPDATE',
          status: 'FIXED',
          opportunityId: 'a1111111-1111-4111-8111-111111111111',
        });
        linkFixes(foreign, [await activeFix({ createdAt: APPLIED_AT })]);
        expect(await markDeployed(foreign)).includes({ statusCode: 201 });
      });

      it('creates the fix for the re-detected member only in a group with a deployed member', async () => {
        const redetected = await suggestionAt('NEW', REDETECTED_AT);
        const applied = await suggestionAt('FIXED', REDETECTED_AT);
        const staleFix = await activeFix({ status: PUBLISHED, createdAt: APPLIED_AT });
        const groupFix = await activeFix({ createdAt: APPLIED_AT });
        linkFixes(redetected, [staleFix]);
        linkFixes(applied, [groupFix]);

        const result = await markDeployed(redetected, applied);
        expect(result).includes({ statusCode: 201 });
        expect(result.fix.id).to.not.equal(groupFix.getId());
        const [, , linked] = fixEntityCollection.setSuggestionsForFixEntity.firstCall.args;
        expect(linked.map((s) => s.getId())).to.deep.equal([redetected.getId()]);
      });

      it('returns the first member\'s fix (200) when every group member has a current fix', async () => {
        // Each member has its own current fix, so returning the last member's fix would fail.
        const first = await suggestionAt('FIXED', REDETECTED_AT);
        const second = await suggestionAt('FIXED', REDETECTED_AT);
        const firstFix = await activeFix({ createdAt: APPLIED_AT });
        const secondFix = await activeFix({ createdAt: REDETECTED_AT });
        linkFixes(first, [firstFix]);
        linkFixes(second, [secondFix]);

        const result = await markDeployed(first, second);
        expect(result).includes({ statusCode: 200 });
        expect(result.fix.id).to.equal(firstFix.getId());
        expect(fixEntityCollection.setSuggestionsForFixEntity).to.not.have.been.called;
      });

      it('returns the newest qualifying fix for a NEW suggestion with two newer fixes', async () => {
        const suggestion = await suggestionAt('NEW', APPLIED_AT);
        const earlier = await activeFix({ createdAt: later(APPLIED_AT, 2000) });
        const newest = await activeFix({ createdAt: later(APPLIED_AT, 9000) });
        linkFixes(suggestion, [earlier, newest]);

        const result = await markDeployed(suggestion);
        expect(result).includes({ statusCode: 200 });
        expect(result.fix.id).to.equal(newest.getId());
      });

      it('reports a suggestion read failure as a per-item 500 without creating a fix', async () => {
        const suggestion = await suggestionAt('NEW', APPLIED_AT);
        linkFixes(suggestion, [await activeFix({ createdAt: APPLIED_AT })]);
        suggestionCollection.findById.withArgs(suggestion.getId()).rejects(new Error('Failed to query'));
        const create = sandbox.spy(fixEntityCollection, 'create');

        const result = await markDeployed(suggestion);
        expect(result).includes({ statusCode: 500, message: 'Failed to query' });
        // The dedupe read failed: no fix was created or linked.
        expect(create).to.not.have.been.called;
        expect(fixEntityCollection.setSuggestionsForFixEntity).to.not.have.been.called;
        expect(suggestionCollection.findById).to.have.been.calledOnce;
      });
    });

    it('can create multiple fixes with different suggestion IDs', async () => {
      const suggestions1 = await Promise.all([
        createSuggestion({ type: 'CONTENT_UPDATE' }),
        createSuggestion({ type: 'REDIRECT_UPDATE' }),
      ]);

      const suggestions2 = await Promise.all([
        createSuggestion({ type: 'METADATA_UPDATE' }),
      ]);

      const fixData = [
        {
          type: 'CONTENT_UPDATE',
          opportunityId,
          suggestionIds: suggestions1.map((s) => s.getId()),
        },
        {
          type: 'REDIRECT_UPDATE',
          opportunityId,
          suggestionIds: suggestions2.map((s) => s.getId()),
        },
        {
          type: 'METADATA_UPDATE',
          opportunityId,
          // No suggestionIds for this one
        },
      ];
      requestContext.data = fixData;

      // Configure the setSuggestionsForFixEntity method for this test
      fixEntityCollection.setSuggestionsForFixEntity.resolves({
        createdItems: [],
        errorItems: [],
        removedCount: 0,
      });

      const response = await fixesController.createFixes(requestContext);
      expect(response).includes({ status: 207 });

      const { fixes, metadata } = await response.json();
      expect(metadata).deep.equals({ total: 3, success: 3, failed: 0 });
      expect(fixes).have.lengthOf(3);

      expect(fixEntityCollection.setSuggestionsForFixEntity).to.have.been.calledTwice;
    });

    it('handles invalid suggestion IDs during fix creation', async () => {
      const validSuggestion = await createSuggestion({ type: 'CONTENT_UPDATE' });
      const invalidSuggestionId = '15345195-62e6-494c-81b1-1d0da0b51d84';

      const fixData = {
        type: 'CONTENT_UPDATE',
        opportunityId,
        suggestionIds: [validSuggestion.getId(), invalidSuggestionId],
      };
      requestContext.data = [fixData];

      // Configure validation failure in setSuggestionsForFixEntity
      suggestionCollection.findById.withArgs(invalidSuggestionId).resolves(null);
      fixEntityCollection.setSuggestionsForFixEntity.rejects(new Error('Invalid suggestion IDs'));

      const response = await fixesController.createFixes(requestContext);
      expect(response).includes({ status: 207 });

      const { fixes, metadata } = await response.json();
      expect(metadata).deep.equals({ total: 1, success: 0, failed: 1 });
      expect(fixes).have.lengthOf(1);
      expect(fixes[0]).includes({ index: 0, statusCode: 500 });
      expect(fixes[0].message).to.include('Invalid suggestion IDs');
    });

    describe('document path enrichment (AEM CS and AEM Edge)', () => {
      let FixesControllerWithStubbedResolver;
      let getIMSPromiseTokenStub;
      let exchangePromiseTokenStub;
      const EDIT_URL = 'https://editor.example.com/page';

      before(async () => {
        const resolveDocumentPathStub = sinon.stub().resolves(EDIT_URL);
        getIMSPromiseTokenStub = sinon.stub().resolves({ promise_token: 'mock-promise-token' });
        exchangePromiseTokenStub = sinon.stub().resolves('mock-ims-access-token');
        const mod = await esmock('../../src/controllers/fixes.js', {
          '../../src/support/document-path-resolver.js': { resolveDocumentPath: resolveDocumentPathStub },
          '../../src/support/utils.js': {
            getIMSPromiseToken: getIMSPromiseTokenStub,
            exchangePromiseToken: exchangePromiseTokenStub,
          },
        });
        FixesControllerWithStubbedResolver = mod.FixesController;
      });

      afterEach(() => {
        getIMSPromiseTokenStub.resetBehavior();
        getIMSPromiseTokenStub.resolves({ promise_token: 'mock-promise-token' });
        exchangePromiseTokenStub.resetBehavior();
        exchangePromiseTokenStub.resolves('mock-ims-access-token');
      });

      it('enriches manual fix (origin aso) with documentPath when site is AEM CS', async () => {
        const mockSite = {
          getDeliveryType: () => 'aem_cs',
          getDeliveryConfig: () => ({ authorURL: 'https://author.example.com' }),
        };
        const mockOpportunity = { getType: () => 'broken-internal-links', getSiteId: () => siteId };
        sandbox.stub(dataAccess.Site, 'findById').withArgs(siteId).resolves(mockSite);
        sandbox.stub(dataAccess.Opportunity, 'findById').withArgs(opportunityId).resolves(mockOpportunity);

        fixesController = new FixesControllerWithStubbedResolver(
          {
            dataAccess,
            pathInfo: { headers: { authorization: 'Bearer token' } },
            log,
          },
          accessControlUtil,
        );

        requestContext.data = [{
          origin: 'aso',
          type: 'CONTENT_UPDATE',
          opportunityId,
          changeDetails: { urlFrom: 'https://example.com/page' },
        }];

        const response = await fixesController.createFixes(requestContext);
        expect(response).includes({ status: 207 });

        const { fixes, metadata } = await response.json();
        expect(metadata).deep.equals({ total: 1, success: 1, failed: 0 });
        expect(fixes[0].fix.changeDetails).to.include({ documentPath: EDIT_URL });
      });

      it('enriches manual fix with documentPath when site is AEM Edge and ContentClient is created', async () => {
        const mockContentClient = {};
        const mockSite = {
          getDeliveryType: () => 'aem_edge',
          getDeliveryConfig: () => ({}),
        };
        const mockOpportunity = { getType: () => 'meta-tags', getSiteId: () => siteId };
        sandbox.stub(dataAccess.Site, 'findById').withArgs(siteId).resolves(mockSite);
        sandbox.stub(dataAccess.Opportunity, 'findById').withArgs(opportunityId).resolves(mockOpportunity);

        const ContentClientStub = { createFrom: sinon.stub().resolves(mockContentClient) };
        const resolveDocumentPathStub = sinon.stub().resolves(EDIT_URL);
        const mod = await esmock('../../src/controllers/fixes.js', {
          '@adobe-aem-sites/spacecat-shared-content-client': { ContentClient: ContentClientStub },
          '../../src/support/document-path-resolver.js': { resolveDocumentPath: resolveDocumentPathStub },
          '../../src/support/utils.js': {
            getIMSPromiseToken: sinon.stub().resolves({ promise_token: 'mock-promise-token' }),
            exchangePromiseToken: sinon.stub().resolves('mock-ims-access-token'),
          },
        });
        const EdgeFixesController = mod.FixesController;

        fixesController = new EdgeFixesController(
          {
            dataAccess,
            log,
          },
          accessControlUtil,
        );

        requestContext.data = [{
          origin: 'aso',
          type: 'METADATA_UPDATE',
          opportunityId,
          changeDetails: { url: 'https://example.com/page' },
        }];

        const response = await fixesController.createFixes(requestContext);
        expect(response).includes({ status: 207 });

        const { fixes, metadata } = await response.json();
        expect(metadata).deep.equals({ total: 1, success: 1, failed: 0 });
        expect(fixes[0].fix.changeDetails).to.include({ documentPath: EDIT_URL });
        expect(ContentClientStub.createFrom).to.have.been.calledOnce;
        expect(resolveDocumentPathStub).to.have.been.calledWith(
          mockSite,
          'meta-tags',
          { url: 'https://example.com/page' },
          'Bearer mock-ims-access-token',
          log,
          mockContentClient,
        );
      });

      it('does not enrich when fix already has documentPath in changeDetails', async () => {
        const mockSite = {
          getDeliveryType: () => 'aem_cs',
          getDeliveryConfig: () => ({ authorURL: 'https://author.example.com' }),
        };
        const mockOpportunity = { getType: () => 'broken-internal-links', getSiteId: () => siteId };
        sandbox.stub(dataAccess.Site, 'findById').withArgs(siteId).resolves(mockSite);
        sandbox.stub(dataAccess.Opportunity, 'findById').withArgs(opportunityId).resolves(mockOpportunity);

        fixesController = new FixesControllerWithStubbedResolver(
          {
            dataAccess,
            pathInfo: { headers: { authorization: 'Bearer token' } },
            log,
          },
          accessControlUtil,
        );

        const existingDocPath = 'https://already-set.com/editor';
        // Batch: one needs enrichment, one already has documentPath so
        // enrichWithDocumentPath returns early at line 333
        requestContext.data = [
          {
            origin: 'aso',
            type: 'CONTENT_UPDATE',
            opportunityId,
            changeDetails: { urlFrom: 'https://example.com/page1' },
          },
          {
            origin: 'aso',
            type: 'CONTENT_UPDATE',
            opportunityId,
            changeDetails: { urlFrom: 'https://example.com/page2', documentPath: existingDocPath },
          },
        ];

        const response = await fixesController.createFixes(requestContext);
        expect(response).includes({ status: 207 });

        const { fixes } = await response.json();
        expect(fixes).have.lengthOf(2);
        expect(fixes[0].fix.changeDetails.documentPath).to.equal(EDIT_URL);
        expect(fixes[1].fix.changeDetails.documentPath).to.equal(existingDocPath);
      });

      it('enriches fix when origin is aso and changeDetails is undefined (branch coverage)', async () => {
        const mockSite = {
          getDeliveryType: () => 'aem_cs',
          getDeliveryConfig: () => ({ authorURL: 'https://author.example.com' }),
        };
        const mockOpportunity = { getType: () => 'broken-internal-links', getSiteId: () => siteId };
        sandbox.stub(dataAccess.Site, 'findById').withArgs(siteId).resolves(mockSite);
        sandbox.stub(dataAccess.Opportunity, 'findById').withArgs(opportunityId).resolves(mockOpportunity);

        fixesController = new FixesControllerWithStubbedResolver(
          {
            dataAccess,
            pathInfo: { headers: { authorization: 'Bearer token' } },
            log,
          },
          accessControlUtil,
        );

        requestContext.data = [{
          origin: 'aso',
          type: 'CONTENT_UPDATE',
          opportunityId,
          changeDetails: undefined,
        }];

        const response = await fixesController.createFixes(requestContext);
        expect(response).includes({ status: 207 });

        const { fixes } = await response.json();
        expect(fixes[0].fix.changeDetails).to.exist;
        expect(fixes[0].fix.changeDetails.documentPath).to.equal(EDIT_URL);
      });

      it('skips enrichment when IMS promise token exchange fails and creates fix', async () => {
        getIMSPromiseTokenStub.rejects(new Error('Missing Authorization header'));
        sandbox.stub(log, 'warn');
        const mockSite = {
          getDeliveryType: () => 'aem_cs',
          getDeliveryConfig: () => ({ authorURL: 'https://author.example.com' }),
        };
        const mockOpportunity = { getType: () => 'broken-internal-links', getSiteId: () => siteId };
        sandbox.stub(dataAccess.Site, 'findById').withArgs(siteId).resolves(mockSite);
        sandbox.stub(dataAccess.Opportunity, 'findById').withArgs(opportunityId).resolves(mockOpportunity);

        fixesController = new FixesControllerWithStubbedResolver(
          { dataAccess, log },
          accessControlUtil,
        );

        requestContext.data = [{
          origin: 'aso',
          type: 'CONTENT_UPDATE',
          opportunityId,
          changeDetails: { urlFrom: 'https://example.com/page' },
        }];

        const response = await fixesController.createFixes(requestContext);
        expect(response).includes({ status: 207 });

        const { fixes } = await response.json();
        expect(fixes[0].fix.changeDetails.documentPath).to.be.undefined;
        expect(log.warn).to.have.been.calledWith(
          sinon.match(/Could not prepare documentPath enrichment/),
        );
      });

      it('skips enrichment when site is not found in prepareDocumentPathEnrichment (second findById returns null)', async () => {
        const mockSite = {
          getDeliveryType: () => 'aem_cs',
          getDeliveryConfig: () => ({ authorURL: 'https://author.example.com' }),
        };
        const mockOpportunity = { getType: () => 'broken-internal-links', getSiteId: () => siteId };
        // checkAccess calls Site.findById first; prepareDocumentPathEnrichment calls it again
        sandbox.stub(dataAccess.Site, 'findById').withArgs(siteId)
          .onFirstCall().resolves(mockSite)
          .onSecondCall()
          .resolves(null);
        sandbox.stub(dataAccess.Opportunity, 'findById').withArgs(opportunityId).resolves(mockOpportunity);

        fixesController = new FixesControllerWithStubbedResolver(
          {
            dataAccess,
            pathInfo: { headers: { authorization: 'Bearer token' } },
            log,
          },
          accessControlUtil,
        );

        requestContext.data = [{
          origin: 'aso',
          type: 'CONTENT_UPDATE',
          opportunityId,
          changeDetails: { urlFrom: 'https://example.com/page' },
        }];

        const response = await fixesController.createFixes(requestContext);
        expect(response).includes({ status: 207 });

        const { fixes } = await response.json();
        expect(fixes[0].fix.changeDetails.documentPath).to.be.undefined;
      });

      it('skips enrichment when opportunity is not found in prepareDocumentPathEnrichment', async () => {
        const mockSite = {
          getDeliveryType: () => 'aem_cs',
          getDeliveryConfig: () => ({ authorURL: 'https://author.example.com' }),
        };
        const mockOpportunity = { getType: () => 'broken-internal-links', getSiteId: () => siteId };
        sandbox.stub(dataAccess.Site, 'findById').withArgs(siteId).resolves(mockSite);
        sandbox.stub(dataAccess.Opportunity, 'findById').withArgs(opportunityId)
          .onFirstCall().resolves(mockOpportunity)
          .onSecondCall()
          .resolves(null);

        fixesController = new FixesControllerWithStubbedResolver(
          {
            dataAccess,
            pathInfo: { headers: { authorization: 'Bearer token' } },
            log,
          },
          accessControlUtil,
        );

        requestContext.data = [{
          origin: 'aso',
          type: 'CONTENT_UPDATE',
          opportunityId,
          changeDetails: { urlFrom: 'https://example.com/page' },
        }];

        const response = await fixesController.createFixes(requestContext);
        expect(response).includes({ status: 207 });

        const { fixes } = await response.json();
        expect(fixes[0].fix.changeDetails.documentPath).to.be.undefined;
      });

      it('does not enrich when fix origin is not aso', async () => {
        const mockSite = {
          getDeliveryType: () => 'aem_cs',
          getDeliveryConfig: () => ({ authorURL: 'https://author.example.com' }),
        };
        const mockOpportunity = { getType: () => 'broken-internal-links', getSiteId: () => siteId };
        sandbox.stub(dataAccess.Site, 'findById').withArgs(siteId).resolves(mockSite);
        sandbox.stub(dataAccess.Opportunity, 'findById').withArgs(opportunityId).resolves(mockOpportunity);

        fixesController = new FixesControllerWithStubbedResolver(
          {
            dataAccess,
            pathInfo: { headers: { authorization: 'Bearer token' } },
            log,
          },
          accessControlUtil,
        );

        // Batch: one aso (enrichment runs), one worker (enrichWithDocumentPath
        // returns early at origin check)
        requestContext.data = [
          {
            origin: 'aso',
            type: 'CONTENT_UPDATE',
            opportunityId,
            changeDetails: { urlFrom: 'https://example.com/page1' },
          },
          {
            origin: 'worker',
            type: 'CONTENT_UPDATE',
            opportunityId,
            changeDetails: { urlFrom: 'https://example.com/page2' },
          },
        ];

        const response = await fixesController.createFixes(requestContext);
        expect(response).includes({ status: 207 });

        const { fixes } = await response.json();
        expect(fixes).have.lengthOf(2);
        expect(fixes[0].fix.changeDetails.documentPath).to.equal(EDIT_URL);
        expect(fixes[1].fix.changeDetails.documentPath).to.be.undefined;
      });

      it('continues when ContentClient.createFrom fails for AEM Edge and logs warning', async () => {
        sandbox.stub(log, 'warn');
        const mockSite = {
          getDeliveryType: () => 'aem_edge',
          getDeliveryConfig: () => ({}),
        };
        const mockOpportunity = { getType: () => 'meta-tags', getSiteId: () => siteId };
        sandbox.stub(dataAccess.Site, 'findById').withArgs(siteId).resolves(mockSite);
        sandbox.stub(dataAccess.Opportunity, 'findById').withArgs(opportunityId).resolves(mockOpportunity);

        const ContentClientStub = { createFrom: sinon.stub().rejects(new Error('ContentClient init failed')) };
        const resolveDocumentPathStub = sinon.stub().resolves(null);
        const mod = await esmock('../../src/controllers/fixes.js', {
          '@adobe-aem-sites/spacecat-shared-content-client': { ContentClient: ContentClientStub },
          '../../src/support/document-path-resolver.js': { resolveDocumentPath: resolveDocumentPathStub },
          '../../src/support/utils.js': {
            getIMSPromiseToken: sinon.stub().resolves({ promise_token: 'mock-promise-token' }),
            exchangePromiseToken: sinon.stub().resolves('mock-ims-access-token'),
          },
        });
        const EdgeFixesController = mod.FixesController;

        fixesController = new EdgeFixesController(
          {
            dataAccess,
            log,
          },
          accessControlUtil,
        );

        requestContext.data = [{
          origin: 'aso',
          type: 'METADATA_UPDATE',
          opportunityId,
          changeDetails: { url: 'https://example.com/page' },
        }];

        const response = await fixesController.createFixes(requestContext);
        expect(response).includes({ status: 207 });

        const { fixes } = await response.json();
        expect(fixes[0].fix.changeDetails.documentPath).to.be.undefined;
        expect(log.warn).to.have.been.calledWith(
          sinon.match(/Could not create ContentClient for AEM Edge documentPath enrichment/),
        );
      });

      it('uses x-promise-token header directly and skips getIMSPromiseToken', async () => {
        getIMSPromiseTokenStub.resetHistory();
        exchangePromiseTokenStub.resetHistory();
        sandbox.stub(log, 'info');

        const mockSite = {
          getDeliveryType: () => 'aem_cs',
          getDeliveryConfig: () => ({ authorURL: 'https://author.example.com' }),
        };
        const mockOpportunity = { getType: () => 'broken-internal-links', getSiteId: () => siteId };
        sandbox.stub(dataAccess.Site, 'findById').withArgs(siteId).resolves(mockSite);
        sandbox.stub(dataAccess.Opportunity, 'findById').withArgs(opportunityId).resolves(mockOpportunity);

        fixesController = new FixesControllerWithStubbedResolver(
          {
            dataAccess,
            pathInfo: { headers: { 'x-promise-token': 'header-promise-token' } },
            log,
          },
          accessControlUtil,
        );

        requestContext.data = [{
          origin: 'aso',
          type: 'CONTENT_UPDATE',
          opportunityId,
          changeDetails: { urlFrom: 'https://example.com/page' },
        }];

        const response = await fixesController.createFixes(requestContext);
        expect(response).includes({ status: 207 });

        const { fixes, metadata } = await response.json();
        expect(metadata).deep.equals({ total: 1, success: 1, failed: 0 });
        expect(fixes[0].fix.changeDetails).to.include({ documentPath: EDIT_URL });
        expect(getIMSPromiseTokenStub).to.not.have.been.called;
        expect(exchangePromiseTokenStub).to.have.been.calledWith(
          sinon.match.any,
          'header-promise-token',
        );
        expect(log.info).to.have.been.calledWith(
          '[document-path-enrichment] using promise token from x-promise-token header',
        );
      });

      it('falls back to getIMSPromiseToken when x-promise-token header is absent', async () => {
        getIMSPromiseTokenStub.resetHistory();
        exchangePromiseTokenStub.resetHistory();
        sandbox.stub(log, 'info');

        const mockSite = {
          getDeliveryType: () => 'aem_cs',
          getDeliveryConfig: () => ({ authorURL: 'https://author.example.com' }),
        };
        const mockOpportunity = { getType: () => 'broken-internal-links', getSiteId: () => siteId };
        sandbox.stub(dataAccess.Site, 'findById').withArgs(siteId).resolves(mockSite);
        sandbox.stub(dataAccess.Opportunity, 'findById').withArgs(opportunityId).resolves(mockOpportunity);

        fixesController = new FixesControllerWithStubbedResolver(
          {
            dataAccess,
            pathInfo: { headers: { authorization: 'Bearer token' } },
            log,
          },
          accessControlUtil,
        );

        requestContext.data = [{
          origin: 'aso',
          type: 'CONTENT_UPDATE',
          opportunityId,
          changeDetails: { urlFrom: 'https://example.com/page' },
        }];

        const response = await fixesController.createFixes(requestContext);
        expect(response).includes({ status: 207 });

        const { fixes, metadata } = await response.json();
        expect(metadata).deep.equals({ total: 1, success: 1, failed: 0 });
        expect(fixes[0].fix.changeDetails).to.include({ documentPath: EDIT_URL });
        expect(getIMSPromiseTokenStub).to.have.been.calledOnce;
        expect(exchangePromiseTokenStub).to.have.been.calledWith(
          sinon.match.any,
          'mock-promise-token',
        );
        expect(log.info).to.have.been.calledWith(
          '[document-path-enrichment] no x-promise-token header, creating promise token via IMS',
        );
      });
    });
  });

  describe('patch fix status', () => {
    async function createFix(fixEntityId, type = 'METADATA_UPDATE', opportunity = opportunityId) {
      const fix = await fixEntityCollection.create({
        fixEntityId,
        type,
        opportunityId: opportunity,
        status: 'PENDING',
      });
      fixEntityCollection.findById.withArgs(fixEntityId).resolves(fix);
      sandbox.stub(fix.patcher, 'save');
      fixEntityCollection.findById.withArgs(fixEntityId).resolves(fix);
      return fix;
    }

    it('responds 403 if the request does not have authorization/access', async () => {
      accessControlUtil.hasAccess.resolves(false);
      const response = await fixesController.patchFixesStatus(requestContext);
      expect(response).includes({ status: 403 });
      expect(await response.json()).deep.equals({
        message: 'Only users belonging to the organization may access fix entities.',
      });
    });

    it('can patch the status of one fix', async () => {
      const fixId = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';
      const fix = await createFix(fixId);
      requestContext.data = [{ id: fixId, status: 'PUBLISHED' }];

      const response = await fixesController.patchFixesStatus(requestContext);
      expect(response).includes({ status: 207 });
      const { fixes, metadata } = await response.json();
      expect(metadata).deep.equals({ total: 1, success: 1, failed: 0 });
      expect(fixes).lengthOf(1);

      expect(fix.getStatus()).equals('PUBLISHED');
      expect(fixes[0]).deep.equals({
        index: 0,
        statusCode: 200,
        fix: { ...FixDto.toJSON(fix), status: 'PUBLISHED' },
        uuid: fixId,
      });

      expect(fix.patcher.save).calledOnce;
    });

    it('can patch the status of multiple fixes', async () => {
      const [fix1, fix2, fix3] = [
        'a4a6055c-de4b-4552-bc0c-01fdb45b98d5',
        '930f8070-508a-4d94-a46c-279d4de2adfb',
        'a9807173-8e8e-4e8c-96f7-0a22d9dc90b8',
      ];
      const fixes = Object.fromEntries(await Promise.all(
        [
          [fix1, 'CONTENT_UPDATE'],
          [fix2, 'REDIRECT_UPDATE'],
          [fix3, 'METADATA_UPDATE'],
        ].map(async ([fixId, type]) => [fixId, await createFix(fixId, type)]),
      ));

      requestContext.data = [
        { id: fix1, status: 'PUBLISHED' },
        { id: fix2, status: 'DEPLOYED' },
        { id: fix3, status: 'ROLLED_BACK' },
      ];

      const response = await fixesController.patchFixesStatus(requestContext);
      expect(response).includes({ status: 207 });
      const { fixes: responseFixes, metadata } = await response.json();
      expect(metadata).deep.equals({ total: 3, success: 3, failed: 0 });
      expect(responseFixes).lengthOf(3);
      expect(responseFixes[0]).deep.equals({
        index: 0,
        statusCode: 200,
        fix: { ...FixDto.toJSON(fixes[fix1]), status: 'PUBLISHED' },
        uuid: fix1,
      });
      expect(responseFixes[1]).deep.equals({
        index: 1,
        statusCode: 200,
        fix: { ...FixDto.toJSON(fixes[fix2]), status: 'DEPLOYED' },
        uuid: fix2,
      });
      expect(responseFixes[2]).deep.equals({
        index: 2,
        statusCode: 200,
        fix: { ...FixDto.toJSON(fixes[fix3]), status: 'ROLLED_BACK' },
        uuid: fix3,
      });
    });

    it('handles different failure modes per patch', async () => {
      const fix1 = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';
      const fix2 = '930f8070-508a-4d94-a46c-279d4de2adfb';
      const fix3 = 'a9807173-8e8e-4e8c-96f7-0a22d9dc90b8';
      const fix4 = 'b4a6055c-de4b-4552-bc0c-01fdb45b98d5';
      const fix5 = 'b04a6c48-0eef-4702-a900-b1bc50c792cc';
      const fix6 = '9b655f98-110d-492c-9bc2-e5a4e578eb9c';
      const fix7 = 'd4c4a248-e0b6-4d13-809a-4a89082274ed';
      const differentOpportunityId = 'c4a6055c-de4b-4552-bc0c-01fdb45b98d5';
      opportunityGetStub
        .withArgs({ opportunityId: differentOpportunityId })
        .callsFake((data) => ({ go: async () => ({ data: { ...data, siteId } }) }));
      const fixes = Object.fromEntries(await Promise.all(
        [
          { id: fix1, type: 'CONTENT_UPDATE' },
          { id: fix2, type: 'REDIRECT_UPDATE', opportunity: differentOpportunityId },
          { id: fix3, type: 'METADATA_UPDATE' },
          { id: fix4, type: 'CODE_CHANGE' },
          { id: fix5, type: 'METADATA_UPDATE' },
          { id: fix6, type: 'CONTENT_UPDATE' },
          { id: fix7, type: 'REDIRECT_UPDATE' },
        ].map(async ({ id, type, opportunity }) => [id, await createFix(id, type, opportunity)]),
      ));
      fixEntityCollection.findById.withArgs(fix1).resolves(null);

      requestContext.data = [
        { id: fix1, status: 'PUBLISHED' },
        { id: fix2, status: 'DEPLOYED' },
        { id: fix3, status: '~~invalid~~' },
        { id: fix4, status: fixes[fix4].getStatus() },
        { id: '', status: 'PUBLISHED' },
        { id: fix6, status: 'PUBLISHED' },
        { id: fix7, status: '' },
      ];

      const response = await fixesController.patchFixesStatus(requestContext);
      expect(response).includes({ status: 207 });

      const { fixes: responseFixes, metadata } = await response.json();
      expect(metadata).deep.equals({ total: 7, success: 1, failed: 6 });
      expect(responseFixes).lengthOf(7);
      expect(responseFixes[0]).deep.equals({
        index: 0,
        statusCode: 404,
        message: 'Fix not found',
        uuid: fix1,
      });
      expect(responseFixes[1]).deep.equals({
        index: 1,
        statusCode: 404,
        message: 'Opportunity not found',
        uuid: fix2,
      });
      expect(responseFixes[2]).includes({
        index: 2,
        statusCode: 400,
        uuid: fix3,
      });
      expect(responseFixes[3]).deep.equal({
        index: 3,
        statusCode: 400,
        message: 'No updates provided',
        uuid: fix4,
      });
      expect(responseFixes[4]).deep.equal({
        index: 4,
        statusCode: 400,
        message: 'fix id is required',
        uuid: '',
      });
      expect(responseFixes[5]).deep.equal({
        index: 5,
        statusCode: 200,
        fix: { ...FixDto.toJSON(fixes[fix6]), status: 'PUBLISHED' },
        uuid: fix6,
      });
      expect(responseFixes[6]).deep.equal({
        index: 6,
        statusCode: 400,
        message: 'fix status is required',
        uuid: fix7,
      });
    });

    it('responds 400 if the request body is not an array', async () => {
      requestContext.data = { id: 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5', status: 'PUBLISHED' };
      const response = await fixesController.patchFixesStatus(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'Request body must be an array of [{ id: <fix id>, status: <fix status> },...]' });
    });

    it('responds 400 if the request body is empty', async () => {
      requestContext.data = '';
      const response = await fixesController.patchFixesStatus(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'No updates provided' });
    });

    it('responds 400 if the site ID parameter is not a uuid', async () => {
      requestContext.params.siteId = 'not-a-uuid';
      const response = await fixesController.patchFixesStatus(requestContext);
      expect(response).includes({ status: 400 });
    });

    it('responds 400 if the opportunity ID parameter is not a uuid', async () => {
      requestContext.params.opportunityId = 'not-a-uuid';
      const response = await fixesController.patchFixesStatus(requestContext);
      expect(response).includes({ status: 400 });
    });
  });

  describe('Patching a fix', () => {
    /** type {Map<string, Set<Suggestion>>} */
    let suggestionsByFix;
    /** type {Map<string, string>} */
    let fixBySuggestion;

    const fixEntityId = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';
    let fix;

    async function createSuggestion(options) {
      options.opportunityId ??= opportunityId;
      options.status ??= 'PENDING';

      const suggestion = await suggestionCollection.create(options);
      // No longer setting fixEntityId directly on suggestions

      suggestionCollection.findById
        .withArgs(suggestion.getId())
        .resolves(suggestion);
      sinon.stub(suggestion.patcher, 'save');

      return suggestion;
    }

    async function setSuggestionFix(suggestion, fixId = null) {
      const id = suggestion.getId();
      const previousFix = fixBySuggestion.get(id);
      if (previousFix) {
        fixBySuggestion.delete(id);
        suggestionsByFix.get(previousFix).delete(suggestion);
      }

      if (fixId) {
        const suggestionsForFix = suggestionsByFix.get(fixId);
        if (suggestionsForFix) {
          suggestionsForFix.add(suggestion);
        } else {
          suggestionsByFix.set(fixId, new Set([suggestion]));
        }
      }
    }

    beforeEach(async () => {
      suggestionsByFix = new Map();
      fixBySuggestion = new Map();
      suggestionCollection.allByIndexKeys.callsFake(
        async ({ fixEntityId: id }) => [...(suggestionsByFix.get(id) ?? [])],
      );

      // Configure the many-to-many relationship method mock
      fixEntityCollection.setSuggestionsForFixEntity.callsFake(
        async (opportunityIdParam, fixEntity, suggestions) => {
          const fixId = fixEntity.getId();
          const suggestionIds = suggestions.map((s) => s.getId());

          // Clear existing relationships for this fix
          suggestionsByFix.set(fixId, new Set());

          // Set new relationships
          for (const suggestionId of suggestionIds) {
            // eslint-disable-next-line no-await-in-loop
            const suggestion = await suggestionCollection.findById(suggestionId);
            if (suggestion) {
              setSuggestionFix(suggestion, fixId);
            }
          }

          return {
            createdItems: suggestionIds
              .map((id) => ({ getSuggestionId: () => id, getFixEntityId: () => fixId })),
            errorItems: [],
            removedCount: 0,
          };
        },
      );

      fix = await fixEntityCollection.create({
        fixEntityId,
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: 'PENDING',
      });
      sandbox.stub(fix.patcher, 'save');
      fixEntityCollection.findById.withArgs(fixEntityId).resolves(fix);
      requestContext.params.fixId = fixEntityId;
      requestContext.attributes = {
        authInfo: { getProfile: () => ({ user_id: testExternalUserId }) },
      };
    });

    it('responds 403 if the request does not have authorization/access', async () => {
      accessControlUtil.hasAccess.resolves(false);
      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 403 });
      expect(await response.json()).deep.equals({
        message: 'Only users belonging to the organization may access fix entities.',
      });
    });

    it('can patch a fix', async () => {
      const suggestions = await Promise.all([
        createSuggestion({ type: 'CONTENT_UPDATE' }),
        createSuggestion({ type: 'REDIRECT_UPDATE' }),
      ]);

      fixEntitySuggestionCollection.allByFixEntityId.resolves(suggestions.map((s) => ({
        getSuggestionId: () => s.getId(),
        getFixEntityId: () => fix.getId(),
      })));

      fixEntityCollection.setSuggestionsForFixEntity.resolves({
        createdItems: suggestions.map((s) => ({
          getSuggestionId: () => s.getId(),
          getFixEntityId: () => fix.getId(),
        })),
        errorItems: [],
        removedCount: 0,
      });

      suggestionCollection.batchGetByKeys.resolves({
        data: suggestions,
        unprocessed: [],
      });
      fixEntityCollection.getSuggestionsByFixEntityId
        .withArgs(fix.getId())
        .resolves(suggestions);

      const executedAt = '2025-05-19T10:27:27.903Z';
      const publishedAt = '2025-05-19T11:27:27.903Z';
      const changeDetails = { arbitrary: 'Changes' };
      requestContext.data = {
        executedBy: 'me',
        executedAt,
        publishedAt,
        changeDetails,
        suggestionIds: suggestions.map((s) => s.getId()),
      };

      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 200 });
      expect(await response.json()).deep.equals(FixDto.toJSON(fix));
      expect(fix.getExecutedBy()).equals(testExternalUserId);
      expect(fix.getExecutedAt()).equals(executedAt);
      expect(fix.getPublishedAt()).equals(publishedAt);
      expect(fix.getChangeDetails()).deep.equals(changeDetails);
      expect(new Set(await fix.getSuggestions())).deep.equals(new Set(suggestions));
    });

    it('falls back to sub claim when user_id is absent', async () => {
      const testSub = 'sub-value@AdobeOrg';
      requestContext.attributes = {
        authInfo: { getProfile: () => ({ sub: testSub }) },
      };
      requestContext.data = { executedBy: 'me' };

      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 200 });
      expect(fix.getExecutedBy()).equals(testSub);
    });

    it('returns 200 even when executedBy is already set to the caller identity (idempotent intent signal)', async () => {
      fix.setExecutedBy(testExternalUserId);
      requestContext.data = { executedBy: 'attacker@evil.org' };

      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 200 });
      expect(fix.getExecutedBy()).equals(testExternalUserId);
    });

    it('returns 400 when executedBy is sent but caller identity cannot be resolved', async () => {
      requestContext.attributes = {};
      requestContext.data = { executedBy: 'me' };

      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 400 });
      const { message } = await response.json();
      expect(message).to.include('resolvable user identity');
    });

    it('can patch a fix origin field', async () => {
      const suggestions = await Promise.all([
        createSuggestion({ type: 'CONTENT_UPDATE' }),
        createSuggestion({ type: 'METADATA_UPDATE' }),
      ]);

      fixEntitySuggestionCollection.allByFixEntityId.resolves(suggestions.map((s) => ({
        getSuggestionId: () => s.getId(),
        getFixEntityId: () => fix.getId(),
      })));

      fixEntityCollection.setSuggestionsForFixEntity.resolves({
        createdItems: suggestions.map((s) => ({
          getSuggestionId: () => s.getId(),
          getFixEntityId: () => fix.getId(),
        })),
        errorItems: [],
        removedCount: 0,
      });

      suggestionCollection.batchGetByKeys.resolves({
        data: suggestions,
        unprocessed: [],
      });
      fixEntityCollection.getSuggestionsByFixEntityId
        .withArgs(fix.getId())
        .resolves(suggestions);

      const newOrigin = FixEntity.ORIGINS.ASO;
      requestContext.data = {
        origin: newOrigin,
        suggestionIds: suggestions.map((s) => s.getId()),
      };

      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 200 });
      const responseData = await response.json();
      expect(responseData).deep.equals(FixDto.toJSON(fix));
      expect(responseData.origin).to.equal(FixEntity.ORIGINS.ASO);
      expect(fix.getOrigin()).equals(newOrigin);
      expect(new Set(await fix.getSuggestions())).deep.equals(new Set(suggestions));
    });

    it('responds 404 if a suggestion does not exist', async () => {
      requestContext.data = {
        suggestionIds: ['15345195-62e6-494c-81b1-1d0da0b51d84'],
      };
      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({
        message: 'Invalid suggestion IDs',
      });
    });

    it('responds 404 if a suggestion belongs to another opportunity', async () => {
      const suggestion = await createSuggestion({
        opportunityId: '15345195-62e6-494c-81b1-1d0da0b51d84',
      });
      requestContext.data = {
        suggestionIds: [suggestion.getId()],
      };

      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({
        message: 'Invalid suggestion IDs',
      });
    });

    it('responds 404 if the fix does not exist', async () => {
      requestContext.params.fixId = 'abb6f435-d7c2-46bb-8665-cf1d5df1e9c4';
      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 404 });
    });

    it('responds 500 for errors', async () => {
      fix.patcher.save.rejects(new Error('Arbitrary Failure'));
      sandbox.stub(log, 'error'); // silence error logging

      requestContext.data = { changeDetails: { arbitrary: 'Changes' } };
      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 500 });
    });

    it('responds 400 if no updates where provided', async () => {
      requestContext.data = {};
      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 400 });
    });

    it('responds 400 if the request contains no data', async () => {
      requestContext.data = null;
      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 400 });
    });

    it('responds 400 if the site ID parameter is not a uuid', async () => {
      requestContext.params.siteId = 'not-a-uuid';
      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 400 });
    });

    it('responds 400 if the opportunity ID parameter is not a uuid', async () => {
      requestContext.params.opportunityId = 'not-a-uuid';
      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 400 });
    });

    it('responds 400 if the fix does not belong to the given opportunity', async () => {
      requestContext.params.opportunityId = 'abb6f435-d7c2-46bb-8665-cf1d5df1e9c4';
      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 404 });
      expect(await response.json()).deep.equals({
        message: 'Opportunity not found',
      });
    });

    it('can patch a fix with empty suggestion IDs array', async () => {
      requestContext.data = {
        suggestionIds: [],
        changeDetails: { arbitrary: 'Changes' },
      };

      fixEntityCollection.setSuggestionsForFixEntity.resolves({
        createdItems: [],
        errorItems: [],
        removedCount: 0,
      });

      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 200 });

      // Verify that setSuggestionsForFixEntity was called with empty array
      expect(fixEntityCollection.setSuggestionsForFixEntity)
        .to.have.been.calledWith(opportunityId, fix, []);
    });

    it('can patch a fix with only suggestion IDs (no other updates)', async () => {
      const suggestions = await Promise.all([
        createSuggestion({ type: 'CONTENT_UPDATE' }),
      ]);

      requestContext.data = {
        suggestionIds: suggestions.map((s) => s.getId()),
      };

      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 200 });

      // Verify that setSuggestionsForFixEntity was called
      expect(fixEntityCollection.setSuggestionsForFixEntity).to.have.been.calledWith(
        opportunityId,
        fix,
        suggestions,
      );
    });

    it('handles setSuggestionsForFixEntity failure gracefully', async () => {
      const suggestions = await Promise.all([
        createSuggestion({ type: 'CONTENT_UPDATE' }),
      ]);

      // Configure setSuggestionsForFixEntity to throw an error
      fixEntityCollection.setSuggestionsForFixEntity.rejects(new Error('Database error'));
      sandbox.stub(log, 'error'); // silence error logging

      requestContext.data = {
        suggestionIds: suggestions.map((s) => s.getId()),
        changeDetails: { arbitrary: 'Changes' },
      };

      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 500 });
      expect(await response.json()).deep.equals({
        message: 'Error updating fix',
      });
    });

    it('can patch a fix with mixed updates including suggestion IDs', async () => {
      const suggestions = await Promise.all([
        createSuggestion({ type: 'CONTENT_UPDATE' }),
        createSuggestion({ type: 'REDIRECT_UPDATE' }),
      ]);

      const executedAt = '2025-05-19T10:27:27.903Z';
      const changeDetails = { arbitrary: 'Changes' };

      requestContext.data = {
        executedBy: 'updated-user',
        executedAt,
        changeDetails,
        suggestionIds: suggestions.map((s) => s.getId()),
      };

      const response = await fixesController.patchFix(requestContext);
      expect(response).includes({ status: 200 });

      // Verify all updates were applied; executedBy is auto-populated from the auth profile
      expect(fix.getExecutedBy()).equals(testExternalUserId);
      expect(fix.getExecutedAt()).equals(executedAt);
      expect(fix.getChangeDetails()).deep.equals(changeDetails);

      // Verify that setSuggestionsForFixEntity was called
      expect(fixEntityCollection.setSuggestionsForFixEntity).to.have.been.calledWith(
        opportunityId,
        fix,
        suggestions,
      );
    });
  });

  describe('fix removal', () => {
    const fixEntityId = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';
    let fix;
    let removeStub;

    beforeEach(async () => {
      fix = await fixEntityCollection.create({
        fixEntityId,
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        status: 'PENDING',
      });
      fixEntityCollection.findById
        .withArgs(fixEntityId)
        .resolves(fix);

      removeStub = sandbox.stub(fixEntityCollection, 'removeByIndexKeys').resolves();
    });

    it('responds 403 if the request does not have authorization/access', async () => {
      accessControlUtil.hasAccess.resolves(false);
      const response = await fixesController.removeFix(requestContext);
      expect(response).includes({ status: 403 });
      expect(await response.json()).deep.equals({
        message: 'Only users belonging to the organization may access fix entities.',
      });
    });

    it('can remove a fix', async () => {
      requestContext.params.fixId = fixEntityId;

      const response = await fixesController.removeFix(requestContext);
      expect(response).includes({ status: 204 });
      expect(fixEntityCollection.removeByIndexKeys).calledOnceWith([{ fixEntityId }]);
    });

    it('responds 404 if the fix does not exist', async () => {
      requestContext.params.fixId = '09e6e14d-75db-4ab5-944d-12de6492a6e4';
      const response = await fixesController.removeFix(requestContext);
      expect(response).includes({ status: 404 });
      expect(await response.json()).deep.equals({ message: 'Fix not found' });
    });

    it('responds 400 if the site ID parameter is not a uuid', async () => {
      requestContext.params.siteId = 'not-a-uuid';
      const response = await fixesController.removeFix(requestContext);
      expect(response).includes({ status: 400 });
    });

    it('responds 400 if the opportunity ID parameter is not a uuid', async () => {
      requestContext.params.opportunityId = 'not-a-uuid';
      const response = await fixesController.removeFix(requestContext);
      expect(response).includes({ status: 400 });
    });

    it('responds 404 if the fix does not belong to the given opportunity', async () => {
      requestContext.params.fixId = fixEntityId;
      requestContext.params.opportunityId = '09e6e14d-75db-4ab5-944d-12de6492a6e4';

      const response = await fixesController.removeFix(requestContext);
      expect(response).includes({ status: 404 });
      expect(await response.json()).deep.equals({
        message: 'Opportunity not found',
      });
    });

    it('responds 500 if the fix cannot be removed', async () => {
      removeStub.rejects(new Error('Arbitrary Failure'));
      requestContext.params.fixId = fixEntityId;
      sandbox.stub(log, 'error'); // silence the error log
      const response = await fixesController.removeFix(requestContext);
      expect(response).includes({ status: 500 });
      expect(await response.json()).deep.equals({
        message: 'Error removing fix: Failed to remove entity fixEntity with ID a4a6055c-de4b-4552-bc0c-01fdb45b98d5',
      });
    });
  });

  describe('revertFixes', () => {
    const fixId1 = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';
    const fixId2 = 'b4a6055c-de4b-4552-bc0c-01fdb45b98d5';
    const fixId3 = 'c4a6055c-de4b-4552-bc0c-01fdb45b98d5';
    const fixId4 = 'd4a6055c-de4b-4552-bc0c-01fdb45b98d5';
    const otherOpportunityId = 'f3d2f1e9-5f4c-4e6b-8c7d-0c7b5a2f1a2f';

    function setSiteDeliveryType(deliveryType = 'aem_cs') {
      dataAccess.Site.entity.get.returns({
        go: async () => ({ data: { siteId, deliveryType } }),
      });
    }

    function setOpportunityType(type = 'broken-backlinks') {
      opportunityGetStub.withArgs({ opportunityId }).callsFake((data) => ({
        go: async () => ({ data: { ...data, siteId, type } }),
      }));
    }

    function dispatcherChangeDetails(changeType = DISPATCHER_REDIRECT_CHANGE_TYPE) {
      return {
        schemaVersion: 2,
        surface: 'ASO',
        target: {
          system: 'aem_cs',
          siteId,
          changeType,
          changes: [{
            targetPath: '/old',
            property: 'redirect',
            intendedValue: '/new',
          }],
        },
      };
    }

    async function createFix({
      fixEntityId,
      status = FixEntity.STATUSES.DEPLOYED,
      opportunity = opportunityId,
      changeDetails = dispatcherChangeDetails(),
    }) {
      const fix = await fixEntityCollection.create({
        fixEntityId,
        type: Suggestion.TYPES.REDIRECT_UPDATE,
        opportunityId: opportunity,
        status,
        changeDetails,
      });
      fixEntityCollection.findById.withArgs(fixEntityId).resolves(fix);
      return fix;
    }

    async function createSuggestion(status = 'FIXED') {
      return suggestionCollection.create({
        opportunityId,
        type: Suggestion.TYPES.REDIRECT_UPDATE,
        status,
      });
    }

    beforeEach(() => {
      setSiteDeliveryType();
      setOpportunityType();
      requestContext.data = { fixIds: [fixId1] };
      requestContext.log = { error: sandbox.stub() };
      requestContext.attributes = {
        authInfo: {
          getProfile: () => ({ email: testExternalUserId, name: 'Test User' }),
        },
      };
      requestContext.pathInfo = { headers: { 'x-product': 'ASO' } };
      suggestionCollection.bulkUpdateStatus.resolves([]);
    });

    it('returns 403 when the caller lacks S2S capability and auto_fix access', async () => {
      accessControlUtil.hasS2SCapability.resolves({ allowed: false, reason: 'not-s2s' });
      accessControlUtil.hasAccess.resolves(false);

      const response = await fixesController.revertFixes(requestContext);

      expect(response).includes({ status: 403 });
      expect(await response.json()).deep.equals({
        message: 'User does not belong to the organization or does not have sufficient permissions',
      });
      expect(accessControlUtil.hasAccess).to.have.been.calledWith(sinon.match.any, 'auto_fix');
    });

    [undefined, 'ACO', ''].forEach((xProduct) => {
      it(`rejects non-S2S callers with x-product ${JSON.stringify(xProduct)} before the org check`, async () => {
        accessControlUtil.hasS2SCapability.resolves({ allowed: false, reason: 'not-s2s' });
        accessControlUtil.hasAccess.resolves(true);
        requestContext.pathInfo = { headers: xProduct === undefined ? {} : { 'x-product': xProduct } };

        const response = await fixesController.revertFixes(requestContext);

        expect(response).includes({ status: 403 });
        expect(await response.json()).to.deep.equal({
          message: 'Fix revert requires the x-product header to be ASO or LLMO',
        });
        expect(accessControlUtil.hasAccess).to.not.have.been.called;
        expect(sqs.sendMessage).to.not.have.been.called;
      });
    });

    it('rejects non-S2S callers without pathInfo headers', async () => {
      accessControlUtil.hasS2SCapability.resolves({ allowed: false, reason: 'not-s2s' });
      requestContext.pathInfo = undefined;

      const response = await fixesController.revertFixes(requestContext);

      expect(response).includes({ status: 403 });
      expect(sqs.sendMessage).to.not.have.been.called;
    });

    it('allows S2S callers with CAP_FIX_ENTITY_CREATE without org access', async () => {
      accessControlUtil.hasS2SCapability.resolves({
        allowed: true,
        clientId: 'client-1',
        consumerId: 'consumer-1',
      });
      accessControlUtil.hasAccess.resolves(false);
      await createFix({ fixEntityId: fixId1 });
      const suggestion = await createSuggestion('FIXED');
      fixEntityCollection.getSuggestionsByFixEntityId.withArgs(fixId1).resolves([suggestion]);
      suggestionCollection.bulkUpdateStatus.resolves([suggestion]);

      const response = await fixesController.revertFixes(requestContext);

      expect(response).includes({ status: 207 });
      const body = await response.json();
      expect(body.metadata).to.deep.equal({ total: 1, success: 1, failed: 0 });
      expect(sqs.sendMessage).to.have.been.calledOnce;
      expect(accessControlUtil.hasAccess).to.not.have.been.called;
    });

    it('allows LLMO product requests when the caller has the site LLMO capability', async () => {
      requestContext.pathInfo = { headers: { 'x-product': 'LLMO' } };
      accessControlUtil.hasLlmoCapabilityForSite.resolves(true);
      await createFix({ fixEntityId: fixId1 });
      const suggestion = await createSuggestion('FIXED');
      fixEntityCollection.getSuggestionsByFixEntityId.withArgs(fixId1).resolves([suggestion]);
      suggestionCollection.bulkUpdateStatus.resolves([suggestion]);

      const response = await fixesController.revertFixes(requestContext);

      expect(response).includes({ status: 207 });
      expect(accessControlUtil.hasAccess).to.have.been.calledWith(sinon.match.object, '');
      expect(accessControlUtil.hasLlmoCapabilityForSite).to.have.been.calledOnce;
      expect(sqs.sendMessage).to.have.been.calledOnce;
    });

    it('rejects LLMO product requests without the site LLMO capability before queueing', async () => {
      requestContext.pathInfo = { headers: { 'x-product': 'LLMO' } };
      accessControlUtil.hasLlmoCapabilityForSite.resolves(false);
      accessControlUtil.llmoForbiddenMessage.callsFake((msg) => msg);

      const response = await fixesController.revertFixes(requestContext);

      expect(response).includes({ status: 403 });
      expect(await response.json()).to.deep.equal({ message: 'Only LLMO administrators can revert fixes' });
      expect(sqs.sendMessage).to.not.have.been.called;
    });

    it('validates request params and body shape', async () => {
      requestContext.params.siteId = 'not-a-uuid';
      let response = await fixesController.revertFixes(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).to.deep.equal({ message: 'Site ID required' });

      requestContext.params.siteId = siteId;
      requestContext.data = undefined;
      response = await fixesController.revertFixes(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).to.deep.equal({ message: 'Request body must contain fixIds' });

      requestContext.data = { fixIds: [] };
      response = await fixesController.revertFixes(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).to.deep.equal({ message: 'fixIds must not be empty' });

      requestContext.data = { fixIds: ['not-a-uuid'] };
      response = await fixesController.revertFixes(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).to.deep.equal({ message: 'Each fixId must be a valid UUID' });

      requestContext.data = { fixIds: Array.from({ length: 101 }, () => fixId1) };
      response = await fixesController.revertFixes(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).to.deep.equal({ message: 'fixIds must contain at most 100 items' });
    });

    it('rejects unsupported opportunity type and non-AEM CS delivery type', async () => {
      setOpportunityType('cwv');
      let response = await fixesController.revertFixes(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).to.deep.equal({
        message: 'Revert is only supported for broken-backlinks opportunities',
      });

      setOpportunityType('broken-backlinks');
      setSiteDeliveryType('aem_edge');
      response = await fixesController.revertFixes(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).to.deep.equal({
        message: 'Revert is only supported for AEM CS sites',
      });
    });

    it('returns per-fix 404, 400, 409, and 202 statuses sorted by request index', async () => {
      requestContext.data = { fixIds: [fixId1, fixId2, fixId3, fixId4] };
      fixEntityCollection.findById.withArgs(fixId1).resolves(null);
      await createFix({ fixEntityId: fixId2, opportunity: otherOpportunityId });
      await createFix({
        fixEntityId: fixId3,
        status: FixEntity.STATUSES.PENDING,
      });
      await createFix({ fixEntityId: fixId4 });
      const inProgressSuggestion = await createSuggestion(Suggestion.STATUSES.IN_PROGRESS);
      fixEntityCollection.getSuggestionsByFixEntityId
        .withArgs(fixId4)
        .resolves([inProgressSuggestion]);

      const response = await fixesController.revertFixes(requestContext);

      expect(response).includes({ status: 207 });
      const body = await response.json();
      expect(body.metadata).to.deep.equal({ total: 4, success: 0, failed: 4 });
      expect(body.fixes.map(({ uuid, statusCode, message }) => ({ uuid, statusCode, message })))
        .to.deep.equal([
          { uuid: fixId1, statusCode: 404, message: 'Fix not found' },
          { uuid: fixId2, statusCode: 404, message: 'Fix not found' },
          { uuid: fixId3, statusCode: 400, message: 'Fix is not revertible' },
          { uuid: fixId4, statusCode: 409, message: 'Revert already in progress' },
        ]);
      expect(sqs.sendMessage).to.not.have.been.called;
    });

    it('dedupes fixIds, updates linked suggestions, and sends the contract SQS message', async () => {
      requestContext.data = { fixIds: [fixId2, fixId1, fixId1] };
      await createFix({ fixEntityId: fixId1 });
      await createFix({ fixEntityId: fixId2, status: FixEntity.STATUSES.PUBLISHED });
      const suggestion1 = await createSuggestion('FIXED');
      const suggestion2 = await createSuggestion('FIXED');
      fixEntityCollection.getSuggestionsByFixEntityId.withArgs(fixId1).resolves([suggestion1]);
      fixEntityCollection.getSuggestionsByFixEntityId
        .withArgs(fixId2)
        .resolves([suggestion2, suggestion1]);
      suggestionCollection.bulkUpdateStatus.resolves([suggestion2, suggestion1]);

      const response = await fixesController.revertFixes(requestContext);

      expect(response).includes({ status: 207 });
      const body = await response.json();
      expect(body.metadata).to.deep.equal({ total: 2, success: 2, failed: 0 });
      expect(body.fixes.map((fix) => ({
        uuid: fix.uuid,
        index: fix.index,
        statusCode: fix.statusCode,
      })))
        .to.deep.equal([
          { uuid: fixId2, index: 0, statusCode: 202 },
          { uuid: fixId1, index: 1, statusCode: 202 },
        ]);
      expect(suggestionCollection.bulkUpdateStatus).to.have.been.calledOnceWith(
        [suggestion2, suggestion1],
        Suggestion.STATUSES.IN_PROGRESS,
      );
      expect(sqs.sendMessage).to.have.been.calledOnceWith(
        'autofix-jobs-queue',
        {
          siteId,
          opportunityId,
          action: 'revert',
          fixIds: [fixId2, fixId1],
          suggestionIds: [suggestion2.getId(), suggestion1.getId()],
          triggeredBy: testExternalUserId,
        },
      );
    });

    it('forwards the x-promise-token header to the worker as promiseToken', async () => {
      await createFix({ fixEntityId: fixId1 });
      const suggestion1 = await createSuggestion('FIXED');
      fixEntityCollection.getSuggestionsByFixEntityId.withArgs(fixId1).resolves([suggestion1]);
      requestContext.pathInfo = { headers: { 'x-product': 'ASO', 'x-promise-token': 'sealed-promise' } };

      const response = await fixesController.revertFixes(requestContext);

      expect(response).includes({ status: 207 });
      expect(sqs.sendMessage).to.have.been.calledOnce;
      expect(sqs.sendMessage.firstCall.args[1].promiseToken).to.deep.equal({ promise_token: 'sealed-promise' });
    });

    [undefined, '', '   '].forEach((headerToken) => {
      it(`sends no promiseToken when the x-promise-token header is ${JSON.stringify(headerToken)}`, async () => {
        await createFix({ fixEntityId: fixId1 });
        const suggestion1 = await createSuggestion('FIXED');
        fixEntityCollection.getSuggestionsByFixEntityId.withArgs(fixId1).resolves([suggestion1]);
        requestContext.pathInfo = { headers: { 'x-product': 'ASO', 'x-promise-token': headerToken } };

        const response = await fixesController.revertFixes(requestContext);

        expect(response).includes({ status: 207 });
        expect(sqs.sendMessage.firstCall.args[1]).to.not.have.property('promiseToken');
      });
    });

    it('restores previous suggestion statuses and returns 500 when SQS send fails', async () => {
      await createFix({ fixEntityId: fixId1 });
      const suggestion1 = await createSuggestion('FIXED');
      const suggestion2 = await createSuggestion('FIXED');
      fixEntityCollection.getSuggestionsByFixEntityId
        .withArgs(fixId1)
        .resolves([suggestion1, suggestion2]);
      suggestionCollection.bulkUpdateStatus.onFirstCall().resolves([suggestion1, suggestion2]);
      suggestionCollection.bulkUpdateStatus.onSecondCall().resolves([suggestion1, suggestion2]);
      sqs.sendMessage.rejects(new Error('SQS unavailable'));

      const response = await fixesController.revertFixes(requestContext);

      expect(response).includes({ status: 500 });
      expect(await response.json()).to.deep.equal({ message: 'Error queueing fix revert' });
      expect(suggestionCollection.bulkUpdateStatus.firstCall.args).to.deep.equal([
        [suggestion1, suggestion2],
        Suggestion.STATUSES.IN_PROGRESS,
      ]);
      expect(suggestionCollection.bulkUpdateStatus.secondCall.args).to.deep.equal([
        [suggestion1, suggestion2],
        'FIXED',
      ]);
      expect(suggestionCollection.bulkUpdateStatus).to.have.been.calledTwice;
    });

    ['NEW', 'SKIPPED', 'OUTDATED', 'REJECTED'].forEach((status) => {
      it(`rejects a fix whose linked suggestions include ${status} without changing statuses`, async () => {
        await createFix({ fixEntityId: fixId1 });
        const fixed = await createSuggestion('FIXED');
        const other = await createSuggestion(status);
        fixEntityCollection.getSuggestionsByFixEntityId
          .withArgs(fixId1)
          .resolves([fixed, other]);

        const response = await fixesController.revertFixes(requestContext);

        expect(response).includes({ status: 207 });
        const body = await response.json();
        expect(body.metadata).to.deep.equal({ total: 1, success: 0, failed: 1 });
        expect(body.fixes[0]).to.include({
          uuid: fixId1,
          statusCode: 400,
          message: 'Fix suggestions are not in FIXED status',
        });
        expect(suggestionCollection.bulkUpdateStatus).to.not.have.been.called;
        expect(sqs.sendMessage).to.not.have.been.called;
      });
    });

    it('retries restoring suggestion statuses after a queue failure and suppresses restore errors on success', async () => {
      await createFix({ fixEntityId: fixId1 });
      const suggestion = await createSuggestion('FIXED');
      fixEntityCollection.getSuggestionsByFixEntityId
        .withArgs(fixId1)
        .resolves([suggestion]);
      suggestionCollection.bulkUpdateStatus.onFirstCall().resolves([suggestion]);
      suggestionCollection.bulkUpdateStatus.onSecondCall().rejects(new Error('temporary restore failure'));
      suggestionCollection.bulkUpdateStatus.onThirdCall().resolves([suggestion]);
      sqs.sendMessage.rejects(new Error('SQS unavailable'));

      const response = await fixesController.revertFixes(requestContext);

      expect(response).includes({ status: 500 });
      expect(await response.json()).to.deep.equal({ message: 'Error queueing fix revert' });
      expect(suggestionCollection.bulkUpdateStatus).to.have.callCount(3);
      expect(suggestionCollection.bulkUpdateStatus.thirdCall.args).to.deep.equal([
        [suggestion],
        'FIXED',
      ]);
      expect(requestContext.log.error).to.not.have.been.calledWithMatch(
        'Fix revert: suggestions left IN_PROGRESS after queue failure; restore failed',
      );
    });

    it('logs a dedicated restore failure after bounded retries while preserving the queue error response', async () => {
      await createFix({ fixEntityId: fixId1 });
      const suggestion = await createSuggestion('FIXED');
      fixEntityCollection.getSuggestionsByFixEntityId
        .withArgs(fixId1)
        .resolves([suggestion]);
      suggestionCollection.bulkUpdateStatus.onFirstCall().resolves([suggestion]);
      suggestionCollection.bulkUpdateStatus.onSecondCall().rejects(new Error('restore failure 1'));
      suggestionCollection.bulkUpdateStatus.onThirdCall().rejects(new Error('restore failure 2'));
      suggestionCollection.bulkUpdateStatus.onCall(3).rejects(new Error('restore failure 3'));
      sqs.sendMessage.rejects(new Error('SQS unavailable'));

      const response = await fixesController.revertFixes(requestContext);

      expect(response).includes({ status: 500 });
      expect(await response.json()).to.deep.equal({ message: 'Error queueing fix revert' });
      expect(suggestionCollection.bulkUpdateStatus).to.have.callCount(4);
      expect(requestContext.log.error).to.have.been.calledWithMatch(
        'Fix revert: suggestions left IN_PROGRESS after queue failure; restore failed',
        {
          status: 'FIXED',
          suggestionIds: [suggestion.getId()],
          attempts: 3,
          error: 'restore failure 3',
        },
      );
      expect(requestContext.log.error).to.have.been.calledWithMatch(
        'Failed to queue fix revert',
        sinon.match.has('error', 'SQS unavailable'),
      );
    });
  });

  describe('FixDto', () => {
    it('serializes fix entity with origin field', async () => {
      const fixData = {
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId,
        changeDetails: { arbitrary: 'test value' },
        origin: FixEntity.ORIGINS.ASO,
        status: FixEntity.STATUSES.DEPLOYED,
        executedBy: 'test-user',
        executedAt: '2025-05-19T01:23:45.678Z',
        deployedAt: '2025-05-19T01:23:45.678Z',
        publishedAt: '2025-05-19T02:23:45.678Z',
      };

      const fix = await fixEntityCollection.create(fixData);
      const serialized = FixDto.toJSON(fix);

      expect(serialized).to.include.keys([
        'id',
        'opportunityId',
        'type',
        'createdAt',
        'executedBy',
        'executedAt',
        'publishedAt',
        'changeDetails',
        'status',
        'origin',
      ]);

      expect(serialized.origin).to.equal(FixEntity.ORIGINS.ASO);
      expect(serialized.status).to.equal(FixEntity.STATUSES.DEPLOYED);
      expect(serialized.type).to.equal(Suggestion.TYPES.CONTENT_UPDATE);
      expect(serialized.opportunityId).to.equal(opportunityId);
      expect(serialized.changeDetails).to.deep.equal({ arbitrary: 'test value' });
      expect(serialized.executedBy).to.equal('test-user');
      expect(serialized.executedAt).to.equal('2025-05-19T01:23:45.678Z');
      expect(serialized.publishedAt).to.equal('2025-05-19T02:23:45.678Z');
    });

    it('serializes fix entity with default origin when not specified', async () => {
      const fixData = {
        type: Suggestion.TYPES.METADATA_UPDATE,
        opportunityId,
        changeDetails: { arbitrary: 'default test' },
      };

      const fix = await fixEntityCollection.create(fixData);
      const serialized = FixDto.toJSON(fix);

      expect(serialized.origin).to.equal(FixEntity.ORIGINS.SPACECAT);
      expect(serialized.status).to.equal(FixEntity.STATUSES.PENDING);
    });
  });

  describe('rollbackFailedFix', () => {
    async function createFixWithStatus(fixEntityId, status, opportunity = opportunityId) {
      const fix = await fixEntityCollection.create({
        fixEntityId,
        type: Suggestion.TYPES.CONTENT_UPDATE,
        opportunityId: opportunity,
        status,
      });
      fixEntityCollection.findById.withArgs(fixEntityId).resolves(fix);
      sandbox.stub(fix.patcher, 'save');
      return fix;
    }

    async function createSuggestionWithStatus(status, opportunity = opportunityId) {
      const suggestion = await suggestionCollection.create({
        opportunityId: opportunity,
        type: Suggestion.TYPES.CONTENT_UPDATE,
        status,
      });
      sandbox.stub(suggestion.patcher, 'save');
      return suggestion;
    }

    it('responds 400 if siteId is not a valid UUID', async () => {
      requestContext.params.siteId = 'not-a-uuid';
      requestContext.params.fixId = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';

      const response = await fixesController.rollbackFailedFix(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'Site ID required' });
    });

    it('responds 400 if opportunityId is not a valid UUID', async () => {
      requestContext.params.opportunityId = 'not-a-uuid';
      requestContext.params.fixId = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';

      const response = await fixesController.rollbackFailedFix(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'Opportunity ID required' });
    });

    it('responds 400 if fixId is not a valid UUID', async () => {
      requestContext.params.fixId = 'not-a-uuid';

      const response = await fixesController.rollbackFailedFix(requestContext);
      expect(response).includes({ status: 400 });
      expect(await response.json()).deep.equals({ message: 'Fix ID required' });
    });

    it('responds 403 if the request does not have authorization/access', async () => {
      requestContext.params.fixId = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';
      accessControlUtil.hasAccess.resolves(false);

      const response = await fixesController.rollbackFailedFix(requestContext);
      expect(response).includes({ status: 403 });
      expect(await response.json()).deep.equals({
        message: 'Only users belonging to the organization may access fix entities.',
      });
    });

    it('responds 404 if the fix is not found', async () => {
      const fixId = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';
      requestContext.params.fixId = fixId;
      fixEntityCollection.findById.withArgs(fixId).resolves(null);

      const response = await fixesController.rollbackFailedFix(requestContext);
      expect(response).includes({ status: 404 });
      expect(await response.json()).deep.equals({ message: 'Fix not found' });
    });

    it('responds 404 if the fix does not belong to the given opportunity', async () => {
      const fixId = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';
      requestContext.params.fixId = fixId;

      const fix = await createFixWithStatus(fixId, 'FAILED', 'different-opportunity-id');
      fixEntityCollection.findById.withArgs(fixId).resolves(fix);

      const response = await fixesController.rollbackFailedFix(requestContext);
      expect(response).includes({ status: 404 });
      expect(await response.json()).deep.equals({ message: 'Opportunity not found' });
    });

    it('responds 400 if the fix is not in FAILED status', async () => {
      const fixId = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';
      requestContext.params.fixId = fixId;

      await createFixWithStatus(fixId, 'PENDING');

      const response = await fixesController.rollbackFailedFix(requestContext);
      expect(response).includes({ status: 400 });
      const json = await response.json();
      expect(json.message).to.include("current status is 'PENDING'");
      expect(json.message).to.include("expected 'FAILED'");
    });

    it('successfully rolls back when fix has no linked suggestions', async () => {
      const fixId = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';
      requestContext.params.fixId = fixId;

      const fix = await createFixWithStatus(fixId, 'FAILED');
      fixEntityCollection.getSuggestionsByFixEntityId
        .withArgs(fixId)
        .resolves([]);
      fixEntityCollection.updateByKeys.resolves();

      const mockUpdatedFix = {
        getId: () => fixId,
        getStatus: () => 'ROLLED_BACK',
        getOpportunityId: () => opportunityId,
        getType: () => 'CONTENT_UPDATE',
        getCreatedAt: () => '2025-05-19T01:23:45.678Z',
        getUpdatedAt: () => '2025-05-19T01:23:45.678Z',
        getExecutedBy: () => 'test-user',
        getExecutedAt: () => '2025-05-19T01:23:45.678Z',
        getDeployedAt: () => '2025-05-19T01:23:45.678Z',
        getPublishedAt: () => '2025-05-19T01:23:45.678Z',
        getChangeDetails: () => ({}),
        getOrigin: () => 'SPACECAT',
        record: { fixEntityId: fixId, status: 'ROLLED_BACK', opportunityId },
      };
      fixEntityCollection.findById.withArgs(fixId)
        .onFirstCall()
        .resolves(fix)
        .onSecondCall()
        .resolves(mockUpdatedFix);

      const response = await fixesController.rollbackFailedFix(requestContext);
      expect(response).includes({ status: 200 });
      const result = await response.json();
      expect(result.fix.fix.status).to.equal('ROLLED_BACK');
      expect(result.suggestions.updated).to.have.lengthOf(0);
      expect(result.message).to.include('0 suggestion(s) marked as SKIPPED');
    });

    it('successfully rolls back a failed fix with suggestions', async () => {
      const fixId = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';
      requestContext.params.fixId = fixId;

      const fix = await createFixWithStatus(fixId, 'FAILED');
      const suggestion1 = await createSuggestionWithStatus('ERROR');
      const suggestion2 = await createSuggestionWithStatus('ERROR');
      suggestion1.setStatus('SKIPPED');
      suggestion2.setStatus('SKIPPED');

      const mockFixEntity = {
        getId: () => fixId,
        getStatus: () => 'ROLLED_BACK',
        getOpportunityId: () => opportunityId,
        getType: () => 'CONTENT_UPDATE',
        getCreatedAt: () => '2025-05-19T01:23:45.678Z',
        getUpdatedAt: () => '2025-05-19T01:23:45.678Z',
        getExecutedBy: () => 'test-user',
        getExecutedAt: () => '2025-05-19T01:23:45.678Z',
        getDeployedAt: () => '2025-05-19T01:23:45.678Z',
        getPublishedAt: () => '2025-05-19T01:23:45.678Z',
        getChangeDetails: () => ({ arbitrary: 'test value' }),
        getOrigin: () => 'SPACECAT',
        record: {
          fixEntityId: fixId,
          status: 'ROLLED_BACK',
          opportunityId,
          type: 'CONTENT_UPDATE',
          createdAt: '2025-05-19T01:23:45.678Z',
        },
      };

      fixEntityCollection.updateByKeys.resolves();
      fixEntityCollection.getSuggestionsByFixEntityId
        .withArgs(fixId)
        .resolves([suggestion1, suggestion2]);
      suggestionCollection.bulkUpdateStatus.resolves([suggestion1, suggestion2]);
      fixEntityCollection.findById.withArgs(fixId)
        .onFirstCall()
        .resolves(fix)
        .onSecondCall()
        .resolves(mockFixEntity);

      const response = await fixesController.rollbackFailedFix(requestContext);
      expect(response).includes({ status: 200 });

      const result = await response.json();
      expect(result.message).to.equal(
        'Fix rolled back successfully. All 2 suggestion(s) marked as SKIPPED.',
      );

      // Check the wrapped response structure
      expect(result.fix).to.exist;
      expect(result.fix.fix.status).to.equal('ROLLED_BACK');
      expect(result.fix.fix.id).to.equal(fixId); // Normalized id field
      expect(result.fix.statusCode).to.equal(200);
      expect(result.fix.index).to.equal(0);
      expect(result.fix.uuid).to.equal(fixId);

      expect(result.suggestions.updated).to.have.lengthOf(2);
      expect(result.suggestions.updated[0].suggestion.status).to.equal('SKIPPED');
      // Normalized id field
      expect(result.suggestions.updated[0].suggestion.id).to.equal(suggestion1.getId());
      expect(result.suggestions.updated[0].statusCode).to.equal(200);
      expect(result.suggestions.updated[0].index).to.equal(0);
      expect(result.suggestions.updated[0].uuid).to.equal(suggestion1.getId());
      expect(result.suggestions.updated[1].suggestion.status).to.equal('SKIPPED');
      // Normalized id field
      expect(result.suggestions.updated[1].suggestion.id).to.equal(suggestion2.getId());
      expect(result.suggestions.updated[1].statusCode).to.equal(200);
      expect(result.suggestions.updated[1].index).to.equal(1);
      expect(result.suggestions.updated[1].uuid).to.equal(suggestion2.getId());
    });

    it('handles fixData with id field when fixEntityId is missing', async () => {
      const fixId = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';
      requestContext.params.fixId = fixId;

      const fix = await createFixWithStatus(fixId, 'FAILED');
      const suggestion1 = await createSuggestionWithStatus('ERROR');
      suggestion1.setStatus('SKIPPED');

      const mockFixEntity = {
        getId: () => fixId,
        getStatus: () => 'ROLLED_BACK',
        getOpportunityId: () => opportunityId,
        getType: () => 'CONTENT_UPDATE',
        getCreatedAt: () => '2025-05-19T01:23:45.678Z',
        getUpdatedAt: () => '2025-05-19T01:23:45.678Z',
        getExecutedBy: () => 'test-user',
        getExecutedAt: () => '2025-05-19T01:23:45.678Z',
        getDeployedAt: () => '2025-05-19T01:23:45.678Z',
        getPublishedAt: () => '2025-05-19T01:23:45.678Z',
        getChangeDetails: () => ({ arbitrary: 'test value' }),
        getOrigin: () => 'SPACECAT',
        record: {
          id: fixId,
          status: 'ROLLED_BACK',
          opportunityId,
          type: 'CONTENT_UPDATE',
          createdAt: '2025-05-19T01:23:45.678Z',
        },
      };

      fixEntityCollection.updateByKeys.resolves();
      fixEntityCollection.getSuggestionsByFixEntityId
        .withArgs(fixId)
        .resolves([suggestion1]);
      suggestionCollection.bulkUpdateStatus.resolves([suggestion1]);
      fixEntityCollection.findById.withArgs(fixId)
        .onFirstCall()
        .resolves(fix)
        .onSecondCall()
        .resolves(mockFixEntity);

      const response = await fixesController.rollbackFailedFix(requestContext);
      expect(response).includes({ status: 200 });

      const result = await response.json();
      expect(result.message).to.equal(
        'Fix rolled back successfully. All 1 suggestion(s) marked as SKIPPED.',
      );

      // With FixDto.toJSON(), the id field is always present because it calls fixEntity.getId()
      // The DTO normalizes the id field regardless of the underlying record structure
      expect(result.fix).to.exist;
      expect(result.fix.fix.status).to.equal('ROLLED_BACK');
      expect(result.fix.fix.id).to.equal(fixId); // DTO always includes id from getId()
      expect(result.fix.statusCode).to.equal(200);
      expect(result.fix.index).to.equal(0);
      expect(result.fix.uuid).to.equal(fixId); // Controller calls fixEntity.getId() directly
    });

    it('responds 500 if an error occurs during rollback', async () => {
      const fixId = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';
      requestContext.params.fixId = fixId;

      const fix = await createFixWithStatus(fixId, 'FAILED');
      fix.patcher.save.rejects(new Error('Database connection failed'));

      const response = await fixesController.rollbackFailedFix(requestContext);
      expect(response).includes({ status: 500 });

      const result = await response.json();
      expect(result.message).to.include('Error rolling back fix:');
    });

    it('reverts fix status and returns 500 when bulkUpdateStatus fails', async () => {
      const fixId = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';
      requestContext.params.fixId = fixId;

      const fix = await createFixWithStatus(fixId, 'FAILED');
      sandbox.spy(fix, 'setStatus');
      const suggestion1 = await createSuggestionWithStatus('ERROR');
      fixEntityCollection.getSuggestionsByFixEntityId
        .withArgs(fixId)
        .resolves([suggestion1]);
      suggestionCollection.bulkUpdateStatus.rejects(new Error('Suggestion update failed'));

      const response = await fixesController.rollbackFailedFix(requestContext);
      expect(response).includes({ status: 500 });

      const result = await response.json();
      expect(result.message).to.equal('Error rolling back fix: Suggestion update failed');

      // Revert should have been attempted: fix status set back to FAILED and save called
      expect(fix.setStatus).to.have.been.calledWith('FAILED');
      expect(fix.patcher.save).to.have.been.calledTwice; // once for ROLLED_BACK, once for revert
    });

    it('returns 500 with bulk error when bulkUpdateStatus fails and revert save also fails', async () => {
      const fixId = 'a4a6055c-de4b-4552-bc0c-01fdb45b98d5';
      requestContext.params.fixId = fixId;

      const fix = await createFixWithStatus(fixId, 'FAILED');
      const suggestion1 = await createSuggestionWithStatus('ERROR');
      fixEntityCollection.getSuggestionsByFixEntityId
        .withArgs(fixId)
        .resolves([suggestion1]);
      suggestionCollection.bulkUpdateStatus.rejects(new Error('Suggestion update failed'));
      fix.patcher.save.onFirstCall().resolves();
      fix.patcher.save.onSecondCall().rejects(new Error('Revert save failed'));

      requestContext.log = { error: sandbox.stub() };

      const response = await fixesController.rollbackFailedFix(requestContext);
      expect(response).includes({ status: 500 });

      const result = await response.json();
      expect(result.message).to.equal('Error rolling back fix: Suggestion update failed');

      expect(requestContext.log.error).to.have.been.calledOnce;
      expect(requestContext.log.error.firstCall.args[0]).to.equal('Failed to revert fix status after suggestion update failure');
    });
  });
});

const ISO_DATE = '2025-05-19T01:23:45.678Z';
function fakeCreateFix(data) {
  data.fixEntityId ??= crypto.randomUUID();
  data.status ??= FixEntity.STATUSES.PENDING;
  data.origin ??= FixEntity.ORIGINS.SPACECAT;
  data.changeDetails ??= { arbitrary: 'details' };
  data.createdAt ??= ISO_DATE;
  data.executedAt ??= ISO_DATE;
  data.executedBy ??= 'test user';
  data.deployedAt ??= ISO_DATE;
  data.publishedAt ??= ISO_DATE;
  data.updatedAt ??= ISO_DATE;

  return { go: async () => ({ data }) };
}

function fakeCreateSuggestion(data) {
  if (data.opportunityId == null) {
    throw new TypeError('opportunityId is required');
  }

  data.createdAt ??= ISO_DATE;
  data.data ??= { arbitrary: 'suggestion' };
  data.kpiDeltas ??= { arbitrary: 'kpi' };
  data.rank ??= 123;
  data.status ??= Suggestion.STATUSES.NEW;
  data.suggestionId ??= crypto.randomUUID();
  data.type ??= 'METADATA_UPDATE';
  data.updatedAt ??= ISO_DATE;
  data.updatedBy ??= 'test user';

  return { go: async () => ({ data }) };
}
