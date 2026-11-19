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

/* eslint-env mocha */

import { Request } from '@adobe/fetch';
import { expect } from 'chai';
import sinon from 'sinon';
import esmock from 'esmock';
import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';
import {
  MAX_RECIPE_BODY_BYTES,
  MAX_RECIPES_PER_OWNER,
  RECIPE_ERROR_CODES,
  RecipeError,
  ValidationError,
} from '@adobe-aem-sites/spacecat-shared-data-access';
import { UnauthorizedProductError } from '../../../src/support/errors.js';
import { EntitlementDenialError } from '../../../src/support/entitlement-denial-error.js';

const ORG = '33333333-3333-4333-8333-333333333333';
const ID = '11111111-1111-4111-8111-111111111111';
const OWNER = 'ims-owner';

function recipe(over = {}) {
  const data = {
    id: ID,
    name: 'my-recipe',
    description: 'Lists my brands.',
    tags: ['brands'],
    searchHints: ['list brands'],
    mode: 'name-only',
    revision: 3,
    createdAt: '2026-11-17T10:00:00.000Z',
    updatedAt: '2026-11-17T11:00:00.000Z',
    body: '---\nname: my-recipe\n---\n',
    ownerId: OWNER,
    organizationId: ORG,
    checksum: 'must-not-be-exposed',
    ...over,
  };
  return {
    getId: () => data.id,
    getName: () => data.name,
    getDescription: () => data.description,
    getTags: () => data.tags,
    getSearchHints: () => data.searchHints,
    getMode: () => data.mode,
    getRevision: () => data.revision,
    getCreatedAt: () => data.createdAt,
    getUpdatedAt: () => data.updatedAt,
    getBody: () => data.body,
  };
}

describe('LlmoCustomRecipesController', () => {
  let sandbox;
  let ctx;
  let AbvRecipe;
  let access;
  let embeddingClient;
  let postgrest;
  let controller;
  let Controller;

  function request(headers = {}, query = '', method = 'GET') {
    ctx.request = new Request(`https://spacecat.test/v2/orgs/${ORG}/custom-recipes${query}`, {
      method,
      headers,
    });
  }

  function user(claims = {}) {
    ctx.attributes.authInfo.withProfile({
      sub: OWNER,
      email: 'human@example.com',
      tenants: [{ id: 'customer-org' }],
      ...claims,
    });
  }

  const payload = (over = {}) => ({
    name: 'my-recipe',
    description: 'Lists my brands.',
    tags: ['brands'],
    searchHints: ['list brands'],
    body: '---\nname: my-recipe\n---\n',
    mode: 'default',
    ...over,
  });

  before(async () => {
    Controller = (await esmock('../../../src/controllers/llmo/llmo-custom-recipes.js', {
      '../../../src/support/access-control-util.js': {
        default: { fromContext: () => access },
      },
      '../../../src/support/lookup-by-topic.js': {
        lookupEmbeddingClientFactory: () => () => embeddingClient,
      },
    })).default;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    AbvRecipe = {
      listByOwner: sandbox.stub().resolves([recipe()]),
      findByOwnerAndId: sandbox.stub().resolves(recipe()),
      countByOwner: sandbox.stub().resolves(0),
      saveRecipe: sandbox.stub().resolves({ recipeId: ID, revision: 1 }),
      removeRecipe: sandbox.stub().resolves(true),
    };
    access = {
      hasAccess: sandbox.stub().resolves(true),
      hasAdminReadAccess: sandbox.stub().returns(false),
    };
    embeddingClient = {
      createEmbeddings: sandbox.stub().callsFake(
        async (texts) => texts.map(() => new Array(1536).fill(0.01)),
      ),
    };
    // The shared query-embedding cache: always a miss, writes accepted.
    const cacheChain = {
      select: () => cacheChain,
      eq: () => cacheChain,
      in: async () => ({ data: [], error: null }),
      upsert: async () => ({ data: null, error: null }),
      update: () => cacheChain,
    };
    postgrest = {
      rpc: sandbox.stub().resolves({ data: 3, error: null }),
      from: sandbox.stub().returns(cacheChain),
    };
    ctx = {
      params: { spaceCatId: ORG, customRecipeId: ID },
      attributes: { authInfo: new AuthInfo().withType('jwt').withAuthenticated(true) },
      dataAccess: {
        Organization: { findById: sandbox.stub().resolves({ id: ORG }) },
        AbvRecipe,
        services: { postgrestClient: postgrest },
      },
      data: payload(),
      log: { error: sandbox.stub(), warn: sandbox.stub(), info: sandbox.stub() },
    };
    user();
    request();
    controller = Controller(ctx);
  });

  afterEach(() => sandbox.restore());

  const bodyOf = async (response) => response.json();

  describe('who may call', () => {
    const everyOperation = [
      'listRecipes', 'createRecipe', 'getRecipe', 'replaceRecipe', 'deleteRecipe',
    ];

    it('refuses unauthenticated, non-JWT, S2S and subject-less sessions on every operation', async () => {
      const session = (type, authenticated) => {
        ctx.attributes.authInfo = new AuthInfo().withType(type).withAuthenticated(authenticated);
        user();
      };
      // Each case starts from a fresh, valid JWT session, so it fails for its own reason.
      const jwt = (claims) => {
        session('jwt', true);
        user(claims);
      };
      const cases = [
        () => session('jwt', false),
        () => session('apikey', true),
        () => jwt({ is_s2s_consumer: true }),
        () => jwt({ sub: '  ' }),
        () => jwt({ sub: undefined }),
      ];
      for (const arrange of cases) {
        arrange();
        for (const name of everyOperation) {
          // eslint-disable-next-line no-await-in-loop
          const response = await controller[name](ctx);
          expect(response.status, name).to.equal(401);
        }
      }
      expect(AbvRecipe.saveRecipe).to.not.have.been.called;
      expect(AbvRecipe.removeRecipe).to.not.have.been.called;
    });

    it('answers 404 for an unknown organization or one the caller cannot use', async () => {
      ctx.dataAccess.Organization.findById.resolves(null);
      expect((await controller.listRecipes(ctx)).status).to.equal(404);
      ctx.dataAccess.Organization.findById.resolves({ id: ORG });
      access.hasAccess.resolves(false);
      expect((await controller.getRecipe(ctx)).status).to.equal(404);
      expect(AbvRecipe.findByOwnerAndId).to.not.have.been.called;
      // Recipe access is the LLMO entitlement check: dropping the product would let others in.
      expect(access.hasAccess).to.have.been.calledWith(sinon.match.object, '', 'LLMO');
    });

    it('requires org-wide LLMO read when FACS is on, for reads and writes', async () => {
      ctx.attributes.facs = { enabled: true };
      user({ facs_permissions: ['llmo/can_view:brand:1'] });
      for (const name of everyOperation) {
        // eslint-disable-next-line no-await-in-loop
        expect((await controller[name](ctx)).status, name).to.equal(403);
      }
      user({ facs_permissions: ['llmo/can_view'] });
      expect((await controller.listRecipes(ctx)).status).to.equal(200);
      expect((await controller.createRecipe(ctx)).status).to.equal(201);
    });

    it('lets a read-only administrator read but not write', async () => {
      user({ is_admin: true, is_read_only_admin: true });
      expect((await controller.listRecipes(ctx)).status).to.equal(200);
      expect((await controller.getRecipe(ctx)).status).to.equal(200);
      for (const name of ['createRecipe', 'replaceRecipe', 'deleteRecipe']) {
        // eslint-disable-next-line no-await-in-loop
        expect((await controller[name](ctx)).status, name).to.equal(403);
      }
      expect(AbvRecipe.saveRecipe).to.not.have.been.called;
      expect(AbvRecipe.removeRecipe).to.not.have.been.called;
    });

    it('treats an administrator like any author unless another author is named', async () => {
      user({ is_admin: true });
      access.hasAdminReadAccess.returns(true);
      await controller.listRecipes(ctx);
      expect(AbvRecipe.listByOwner).to.have.been.calledOnceWith({
        organizationId: ORG, ownerId: OWNER, mode: undefined,
      });
    });

    describe('reading another author\'s recipes', () => {
      const OTHER = 'other-author@example.com';

      it('lets an administrator list and read the named author, and logs it', async () => {
        access.hasAdminReadAccess.returns(true);
        request({}, `?ownerId=${OTHER}`);
        expect((await controller.listRecipes(ctx)).status).to.equal(200);
        expect(AbvRecipe.listByOwner.firstCall.args[0].ownerId).to.equal(OTHER);
        expect((await controller.getRecipe(ctx)).status).to.equal(200);
        expect(AbvRecipe.findByOwnerAndId.firstCall.args[0]).to.include({
          organizationId: ORG, ownerId: OTHER, recipeId: ID,
        });
        const logged = ctx.log.info.getCalls().filter((c) => c.args[0] === 'Custom recipe admin read');
        expect(logged).to.have.length(2);
        expect(logged[0].args[1]).to.include({ adminId: OWNER, ownerId: OTHER, orgId: ORG });
      });

      it('lets a read-only administrator read, but never write, another author', async () => {
        user({ is_admin: true, is_read_only_admin: true });
        access.hasAdminReadAccess.returns(true);
        request({}, `?ownerId=${OTHER}`);
        expect((await controller.getRecipe(ctx)).status).to.equal(200);
        for (const name of ['createRecipe', 'replaceRecipe', 'deleteRecipe']) {
          // eslint-disable-next-line no-await-in-loop
          expect((await controller[name](ctx)).status, name).to.equal(403);
        }
      });

      it('keeps writes with the caller even for a full administrator', async () => {
        access.hasAdminReadAccess.returns(true);
        request({ 'If-Match': '"1"' }, `?ownerId=${OTHER}`, 'PUT');
        ctx.data = payload();
        await controller.replaceRecipe(ctx);
        expect(AbvRecipe.saveRecipe.firstCall.args[0].ownerId).to.equal(OWNER);
        request({}, `?ownerId=${OTHER}`, 'DELETE');
        await controller.deleteRecipe(ctx);
        expect(AbvRecipe.removeRecipe.firstCall.args[0].ownerId).to.equal(OWNER);
      });

      it('refuses everyone else, without touching storage', async () => {
        request({}, `?ownerId=${OTHER}`);
        for (const name of ['listRecipes', 'getRecipe']) {
          // eslint-disable-next-line no-await-in-loop
          const response = await controller[name](ctx);
          expect(response.status, name).to.equal(403);
          // eslint-disable-next-line no-await-in-loop
          expect((await bodyOf(response)).code).to.equal('FORBIDDEN');
        }
        expect(AbvRecipe.listByOwner).to.not.have.been.called;
        expect(AbvRecipe.findByOwnerAndId).to.not.have.been.called;
      });

      it('allows naming yourself and rejects an empty or oversized ownerId', async () => {
        request({}, `?ownerId=${OWNER}`);
        expect((await controller.listRecipes(ctx)).status).to.equal(200);
        access.hasAdminReadAccess.returns(true);
        for (const bad of ['%20', 'x'.repeat(257)]) {
          request({}, `?ownerId=${bad}`);
          // eslint-disable-next-line no-await-in-loop
          expect((await controller.listRecipes(ctx)).status, bad).to.equal(400);
        }
      });

      it('searches the named author for an administrator', async () => {
        access.hasAdminReadAccess.returns(true);
        request({}, `?query=brands&ownerId=${OTHER}`);
        await controller.listRecipes(ctx);
        const [, args] = postgrest.rpc.firstCall.args;
        expect(args).to.include({ p_owner_id: OTHER });
      });
    });

    it('maps product-access denials to 403', async () => {
      access.hasAccess.rejects(new UnauthorizedProductError('no LLMO'));
      expect((await controller.listRecipes(ctx)).status).to.equal(403);
      access.hasAccess.rejects(new EntitlementDenialError('denied'));
      const response = await controller.listRecipes(ctx);
      expect(response.status).to.equal(403);
      expect((await bodyOf(response)).code).to.equal('FORBIDDEN');
    });
  });

  describe('listRecipes', () => {
    it('lists the caller own recipes without their text', async () => {
      const response = await controller.listRecipes(ctx);
      expect(response.status).to.equal(200);
      expect(response.headers.get('Cache-Control')).to.equal('private, no-store');
      const { recipes } = await bodyOf(response);
      expect(recipes).to.deep.equal([{
        id: ID,
        name: 'my-recipe',
        description: 'Lists my brands.',
        tags: ['brands'],
        searchHints: ['list brands'],
        mode: 'name-only',
        revision: 3,
        createdAt: '2026-11-17T10:00:00.000Z',
        updatedAt: '2026-11-17T11:00:00.000Z',
      }]);
      expect(AbvRecipe.listByOwner).to.have.been.calledOnceWith({
        organizationId: ORG, ownerId: OWNER, mode: undefined,
      });
    });

    it('filters by mode and rejects an unknown mode', async () => {
      request({}, '?mode=default');
      await controller.listRecipes(ctx);
      expect(AbvRecipe.listByOwner.firstCall.args[0].mode).to.equal('default');
      request({}, '?mode=public');
      expect((await controller.listRecipes(ctx)).status).to.equal(400);
    });
  });

  describe('search', () => {
    const hitRow = {
      recipe_id: ID,
      name: 'my-recipe',
      description: 'Lists my brands.',
      tags: ['brands'],
      mode: 'default',
      recipe_revision: 3,
      score: 0.9,
    };

    it('searches the caller\'s own recipes by meaning', async () => {
      postgrest.rpc.resolves({ data: [hitRow], error: null });
      request({}, '?query=list%20brands');
      const response = await controller.listRecipes(ctx);
      expect(response.status).to.equal(200);
      const json = await bodyOf(response);
      expect(json.searchMode).to.equal('semantic');
      expect(json.recipes).to.deep.equal([{
        id: ID,
        name: 'my-recipe',
        description: 'Lists my brands.',
        tags: ['brands'],
        mode: 'default',
        revision: 3,
        score: 0.9,
      }]);
      const [, args] = postgrest.rpc.firstCall.args;
      expect(args).to.include({ p_organization_id: ORG, p_owner_id: OWNER });
      // The shared query-embedding cache is used on purpose, like the other semantic lookups.
      expect(postgrest.from).to.have.been.calledWith('semantic_query_embedding');
    });

    it('leaves name-only recipes out of a search unless mode=name-only', async () => {
      postgrest.rpc.resolves({ data: [], error: null });
      request({}, '?query=brands');
      await controller.listRecipes(ctx);
      expect(postgrest.rpc.firstCall.args[1].p_default_only).to.equal(true);
      postgrest.rpc.resetHistory();
      request({}, '?query=brands&mode=name-only');
      await controller.listRecipes(ctx);
      expect(postgrest.rpc.firstCall.args[1].p_default_only).to.equal(false);
    });

    it('returns 500, not keyword results, when the vector search itself fails', async () => {
      postgrest.rpc.resolves({ data: null, error: { code: 'XX000', message: 'boom' } });
      request({}, '?query=list%20brands');
      const response = await controller.listRecipes(ctx);
      expect(response.status).to.equal(500);
      expect(AbvRecipe.listByOwner).to.not.have.been.called;
    });

    describe('keyword fallback', () => {
      beforeEach(() => {
        embeddingClient.createEmbeddings.rejects(new Error('429'));
        AbvRecipe.listByOwner.resolves([recipe({ mode: 'default' }), recipe({
          id: 'x', name: 'other', description: 'nothing', tags: [], searchHints: [],
        })]);
      });

      it('answers from the author\'s own recipes when the query cannot be embedded', async () => {
        request({}, '?query=list%20brands');
        const json = await bodyOf(await controller.listRecipes(ctx));
        expect(json.searchMode).to.equal('keyword');
        expect(json.recipes).to.have.length(1);
        expect(json.recipes[0]).to.include({ id: ID, name: 'my-recipe', revision: 3 });
        const events = ctx.log.warn.getCalls().map((c) => c.args[1]?.event);
        expect(events).to.include('abv-recipe-search-fallback');
      });

      it('falls back to keywords when the embed is still pending at the deadline', async () => {
        const clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        embeddingClient.createEmbeddings.callsFake(() => new Promise(() => {}));
        request({}, '?query=list%20brands');
        const pending = controller.listRecipes(ctx);
        await clock.tickAsync(1999);
        expect(AbvRecipe.listByOwner).to.not.have.been.called;
        await clock.tickAsync(2);
        const json = await bodyOf(await pending);
        expect(json.searchMode).to.equal('keyword');
        expect(json.recipes).to.have.length(1);
      });

      it('lists only default recipes unless mode=name-only', async () => {
        request({}, '?query=brands');
        await controller.listRecipes(ctx);
        expect(AbvRecipe.listByOwner.firstCall.args[0].mode).to.equal('default');
        request({}, '?query=brands&mode=name-only');
        await controller.listRecipes(ctx);
        expect(AbvRecipe.listByOwner.secondCall.args[0].mode).to.equal(undefined);
      });
    });

    it('rejects an empty query and a bad limit', async () => {
      request({}, '?query=%20');
      expect((await controller.listRecipes(ctx)).status).to.equal(400);
      request({}, '?query=a&limit=99');
      expect((await controller.listRecipes(ctx)).status).to.equal(400);
    });
  });

  describe('repairRecipes', () => {
    const OTHER_OWNER = 'ims-other-author';
    const gap = {
      recipe_id: ID, organization_id: ORG, owner_id: OWNER, recipe_revision: 3,
    };
    const gapsAre = (rows) => postgrest.rpc.callsFake(async (name) => (
      name === 'rpc_abv_recipe_embedding_gaps'
        ? { data: rows, error: null } : { data: 3, error: null }));

    beforeEach(() => {
      access.isLLMOAdministrator = sandbox.stub().returns(true);
      access.hasLlmoAdminCapability = sandbox.stub().returns(true);
      ctx.attributes.authInfo.withProfile({
        sub: OWNER, tenants: [{ id: 'customer-org' }], is_llmo_administrator: true,
      });
    });

    it('re-embeds recipes without vectors and returns only counts', async () => {
      gapsAre([gap]);
      const response = await controller.repairRecipes(ctx);
      expect(response.status).to.equal(200);
      expect(await bodyOf(response)).to.deep.equal({ found: 1, repaired: 1, failed: 0 });
    });

    it('asks for at most 25 recipes per call', async () => {
      gapsAre([]);
      await controller.repairRecipes(ctx);
      const [name, args] = postgrest.rpc.firstCall.args;
      expect(name).to.equal('rpc_abv_recipe_embedding_gaps');
      expect(args).to.include({ p_organization_id: ORG, p_limit: 25 });
    });

    it('repairs the recipes of other authors, not only the administrator\'s own', async () => {
      gapsAre([{ ...gap, owner_id: OTHER_OWNER }]);
      const json = await bodyOf(await controller.repairRecipes(ctx));
      expect(json).to.deep.equal({ found: 1, repaired: 1, failed: 0 });
      expect(AbvRecipe.findByOwnerAndId).to.have.been.calledOnceWith({
        organizationId: ORG, ownerId: OTHER_OWNER, recipeId: ID,
      });
      const swap = postgrest.rpc.getCalls().find((c) => c.args[0] === 'wrpc_swap_abv_recipe_embeddings');
      expect(swap.args[1]).to.include({ p_owner_id: OTHER_OWNER, p_organization_id: ORG });
    });

    it('stops starting new embeds once the repair budget is spent and returns partial counts', async () => {
      const clock = sandbox.useFakeTimers({ toFake: ['Date'], now: 0 });
      gapsAre([gap, { ...gap, recipe_id: 'other-recipe' }]);
      // The first embed takes longer than the whole budget, so the second gap is never started.
      embeddingClient.createEmbeddings.callsFake(async (texts) => {
        clock.tick(25000);
        return texts.map(() => new Array(1536).fill(0.01));
      });
      const json = await bodyOf(await controller.repairRecipes(ctx));
      expect(json).to.deep.equal({ found: 2, repaired: 1, failed: 0 });
      expect(AbvRecipe.findByOwnerAndId).to.have.been.calledOnce;
    });

    it('counts a recipe saved again meanwhile as failed, not repaired', async () => {
      gapsAre([gap]);
      AbvRecipe.findByOwnerAndId.resolves(recipe({ revision: 4 }));
      const json = await bodyOf(await controller.repairRecipes(ctx));
      expect(json).to.deep.equal({ found: 1, repaired: 0, failed: 1 });
    });

    it('counts a failed embed as failed and logs it without recipe text', async () => {
      gapsAre([gap]);
      embeddingClient.createEmbeddings.rejects(new Error('429 for SECRET-RECIPE-TEXT'));
      AbvRecipe.findByOwnerAndId.resolves(recipe({
        name: 'secret-name', description: 'SECRET-RECIPE-TEXT', body: 'SECRET-BODY',
      }));
      const json = await bodyOf(await controller.repairRecipes(ctx));
      expect(json).to.deep.equal({ found: 1, repaired: 0, failed: 1 });
      const warning = ctx.log.warn.getCalls().find((c) => c.args[0] === 'Custom recipe repair failed');
      expect(warning.args[1]).to.include({
        event: 'abv-recipe-embed-failed', orgId: ORG, recipeId: ID,
      });
      const logged = JSON.stringify([
        ...ctx.log.warn.args, ...ctx.log.info.args, ...ctx.log.error.args,
      ]);
      ['SECRET-RECIPE-TEXT', 'SECRET-BODY', 'secret-name'].forEach((text) => {
        expect(logged).to.not.include(text);
      });
    });

    it('denies a session spanning several organizations', async () => {
      ctx.attributes.authInfo.withProfile({
        sub: OWNER, tenants: [{ id: 'a' }, { id: 'b' }],
      });
      expect((await controller.repairRecipes(ctx)).status).to.equal(403);
    });

    it('denies callers who are not organization administrators', async () => {
      access.isLLMOAdministrator.returns(false);
      expect((await controller.repairRecipes(ctx)).status).to.equal(403);
    });

    describe('with FACS on', () => {
      const facs = (permissions, adminCapability = true) => {
        ctx.attributes.facs = { enabled: true };
        access.hasLlmoAdminCapability.returns(adminCapability);
        ctx.attributes.authInfo.withProfile({
          sub: OWNER,
          tenants: [{ id: 'customer-org' }],
          facs_enabled: true,
          facs_permissions: permissions,
        });
      };

      it('needs org-wide can_view, can_configure and the administrator capability', async () => {
        gapsAre([]);
        facs(['llmo/can_view', 'llmo/can_configure']);
        expect((await controller.repairRecipes(ctx)).status).to.equal(200);
      });

      it('denies a caller without can_configure', async () => {
        facs(['llmo/can_view']);
        expect((await controller.repairRecipes(ctx)).status).to.equal(403);
      });

      it('denies a caller without the administrator capability', async () => {
        facs(['llmo/can_view', 'llmo/can_configure'], false);
        expect((await controller.repairRecipes(ctx)).status).to.equal(403);
      });

      // Each activation marker alone must select the FACS path: dropping either operand of
      // `facs_enabled === true || facs.enabled` makes one of these cases fall to the non-FACS rule.
      const markers = {
        'the profile facs_enabled claim alone': (permissions) => {
          ctx.attributes.facs = { enabled: false };
          ctx.attributes.authInfo.withProfile({
            sub: OWNER,
            tenants: [{ id: 'customer-org' }],
            facs_enabled: true,
            facs_permissions: permissions,
          });
        },
        'the facsWrapper attribute alone': (permissions) => {
          ctx.attributes.facs = { enabled: true };
          ctx.attributes.authInfo.withProfile({
            sub: OWNER,
            tenants: [{ id: 'customer-org' }],
            facs_permissions: permissions,
          });
        },
      };

      Object.entries(markers).forEach(([label, activate]) => {
        describe(`activated by ${label}`, () => {
          beforeEach(() => {
            // The non-FACS rule would grant: only the FACS branch can deny.
            access.isLLMOAdministrator.returns(true);
          });

          it('allows can_configure plus the administrator capability', async () => {
            activate(['llmo/can_view', 'llmo/can_configure']);
            access.hasLlmoAdminCapability.returns(true);
            gapsAre([]);
            expect((await controller.repairRecipes(ctx)).status).to.equal(200);
          });

          it('denies without can_configure', async () => {
            activate(['llmo/can_view']);
            access.hasLlmoAdminCapability.returns(true);
            expect((await controller.repairRecipes(ctx)).status).to.equal(403);
          });

          it('denies without the administrator capability', async () => {
            activate(['llmo/can_view', 'llmo/can_configure']);
            access.hasLlmoAdminCapability.returns(false);
            expect((await controller.repairRecipes(ctx)).status).to.equal(403);
          });
        });
      });

      it('does not consult the non-FACS administrator check', async () => {
        facs(['llmo/can_view', 'llmo/can_configure']);
        access.isLLMOAdministrator.returns(false);
        gapsAre([]);
        expect((await controller.repairRecipes(ctx)).status).to.equal(200);
      });
    });
  });

  describe('getRecipe', () => {
    it('returns the recipe with its text and revision tag', async () => {
      const response = await controller.getRecipe(ctx);
      expect(response.status).to.equal(200);
      expect(response.headers.get('ETag')).to.equal('"3"');
      const json = await bodyOf(response);
      expect(json.body).to.equal('---\nname: my-recipe\n---\n');
      expect(json).to.not.have.any.keys('ownerId', 'organizationId', 'checksum');
      expect(AbvRecipe.findByOwnerAndId).to.have.been.calledOnceWith({
        organizationId: ORG, ownerId: OWNER, recipeId: ID,
      });
    });

    it('answers the same 404 for a missing, deleted or foreign recipe', async () => {
      AbvRecipe.findByOwnerAndId.resolves(null);
      const response = await controller.getRecipe(ctx);
      expect(response.status).to.equal(404);
      expect(await bodyOf(response)).to.deep.equal({
        code: 'RECIPE_NOT_FOUND', message: 'Recipe not found',
      });
    });
  });

  describe('createRecipe', () => {
    it('saves under the session subject, never a payload owner, and returns the saved recipe', async () => {
      ctx.data = payload({ ownerId: 'forged', organizationId: 'forged-org', mode: 'default' });
      const response = await controller.createRecipe(ctx);
      expect(response.status).to.equal(201);
      expect(response.headers.get('ETag')).to.equal('"3"');
      expect(AbvRecipe.saveRecipe).to.have.been.calledOnceWith({
        organizationId: ORG,
        ownerId: OWNER,
        name: 'my-recipe',
        description: 'Lists my brands.',
        tags: ['brands'],
        searchHints: ['list brands'],
        body: '---\nname: my-recipe\n---\n',
        mode: 'default',
      });
    });

    it('defaults to name-only so a recipe is not searchable unless asked', async () => {
      ctx.data = payload({ mode: undefined });
      await controller.createRecipe(ctx);
      expect(AbvRecipe.saveRecipe.firstCall.args[0].mode).to.equal('name-only');
    });

    it('rejects a bad body, mode, size and the recipe after the limit, before writing', async () => {
      ctx.data = 'nope';
      expect((await controller.createRecipe(ctx)).status).to.equal(400);
      ctx.data = payload({ body: '' });
      expect((await controller.createRecipe(ctx)).status).to.equal(400);
      ctx.data = payload({ mode: 'public' });
      expect((await controller.createRecipe(ctx)).status).to.equal(400);
      ctx.data = payload({ body: 'x'.repeat(MAX_RECIPE_BODY_BYTES + 1) });
      expect((await controller.createRecipe(ctx)).status).to.equal(413);
      ctx.data = payload();
      AbvRecipe.countByOwner.resolves(MAX_RECIPES_PER_OWNER);
      const response = await controller.createRecipe(ctx);
      expect(response.status).to.equal(409);
      expect((await bodyOf(response)).code).to.equal('LIMIT_REACHED');
      expect(AbvRecipe.saveRecipe).to.not.have.been.called;
    });

    it('takes back a save that went over the limit when creates raced at it', async () => {
      AbvRecipe.countByOwner.onFirstCall().resolves(MAX_RECIPES_PER_OWNER - 1);
      AbvRecipe.countByOwner.onSecondCall().resolves(MAX_RECIPES_PER_OWNER + 1);
      const response = await controller.createRecipe(ctx);
      expect(response.status).to.equal(409);
      expect((await bodyOf(response)).code).to.equal('LIMIT_REACHED');
      expect(AbvRecipe.removeRecipe).to.have.been.calledOnceWith({
        organizationId: ORG, ownerId: OWNER, recipeId: ID,
      });
      expect(ctx.log.warn.getCalls().map((c) => c.args[1]?.event)).to.include('abv-recipe-limit-race');
      expect(embeddingClient.createEmbeddings).to.not.have.been.called;
    });

    it('keeps a save that lands exactly on the limit', async () => {
      AbvRecipe.countByOwner.onFirstCall().resolves(MAX_RECIPES_PER_OWNER - 1);
      AbvRecipe.countByOwner.onSecondCall().resolves(MAX_RECIPES_PER_OWNER);
      expect((await controller.createRecipe(ctx)).status).to.equal(201);
      expect(AbvRecipe.removeRecipe).to.not.have.been.called;
    });

    it('maps a name conflict and a field the data layer rejects', async () => {
      AbvRecipe.saveRecipe.rejects(new RecipeError(RECIPE_ERROR_CODES.NAME_CONFLICT, 'raw db text'));
      const conflict = await controller.createRecipe(ctx);
      expect(conflict.status).to.equal(409);
      expect((await bodyOf(conflict)).message).to.equal('You already have a recipe with this name');
      AbvRecipe.saveRecipe.rejects(new ValidationError('name must be lowercase'));
      const invalid = await controller.createRecipe(ctx);
      expect(invalid.status).to.equal(400);
      expect((await bodyOf(invalid)).code).to.equal('INVALID_RECIPE');
    });

    it('answers 404 if the recipe is gone when read back', async () => {
      AbvRecipe.findByOwnerAndId.resolves(null);
      expect((await controller.createRecipe(ctx)).status).to.equal(404);
    });
  });

  describe('replaceRecipe', () => {
    it('rejects a replace without mode, tags or searchHints before writing', async () => {
      const cases = [
        ['mode', 'INVALID_MODE', 'mode is required when replacing a recipe'],
        ['tags', 'INVALID_RECIPE', 'tags is required when replacing a recipe'],
        ['searchHints', 'INVALID_RECIPE', 'searchHints is required when replacing a recipe'],
      ];
      for (const [field, code, message] of cases) {
        for (const value of [undefined, null]) {
          ctx.data = payload({ revision: 3, [field]: value });
          // eslint-disable-next-line no-await-in-loop
          const response = await controller.replaceRecipe(ctx);
          expect(response.status, field).to.equal(400);
          // eslint-disable-next-line no-await-in-loop
          expect(await bodyOf(response)).to.deep.equal({ code, message });
        }
      }
      ctx.data = payload({ revision: 3, mode: 'public' });
      expect((await controller.replaceRecipe(ctx)).status).to.equal(400);
      expect(AbvRecipe.saveRecipe).to.not.have.been.called;
    });

    it('saves a new revision with the revision the caller read, from the body', async () => {
      ctx.data = payload({ revision: 3 });
      const response = await controller.replaceRecipe(ctx);
      expect(response.status).to.equal(200);
      expect(AbvRecipe.saveRecipe).to.have.been.calledOnceWith(sinon.match({
        organizationId: ORG, ownerId: OWNER, recipeId: ID, expectedRevision: 3,
      }));
    });

    it('takes the revision from If-Match, which wins over the body', async () => {
      request({ 'If-Match': '"5"' }, '', 'PUT');
      ctx.data = payload({ revision: 3 });
      await controller.replaceRecipe(ctx);
      expect(AbvRecipe.saveRecipe.firstCall.args[0].expectedRevision).to.equal(5);
    });

    it('requires and validates the revision before writing', async () => {
      ctx.data = payload();
      const missing = await controller.replaceRecipe(ctx);
      expect(missing.status).to.equal(428);
      expect((await bodyOf(missing)).code).to.equal('REVISION_REQUIRED');
      for (const revision of [0, -1, 1.5, '3', null]) {
        ctx.data = payload({ revision });
        // eslint-disable-next-line no-await-in-loop
        expect((await controller.replaceRecipe(ctx)).status, String(revision)).to.equal(400);
      }
      request({ 'If-Match': '3' }, '', 'PUT');
      expect((await controller.replaceRecipe(ctx)).status).to.equal(400);
      request({ 'If-Match': '"abc"' }, '', 'PUT');
      expect((await controller.replaceRecipe(ctx)).status).to.equal(400);
      expect(AbvRecipe.saveRecipe).to.not.have.been.called;
    });

    it('maps a stale revision to 412, a missing or foreign recipe to 404 and a name clash to 409', async () => {
      ctx.data = payload({ revision: 1 });
      const codes = [
        [RECIPE_ERROR_CODES.REVISION_CONFLICT, 412],
        [RECIPE_ERROR_CODES.RECIPE_NOT_FOUND, 404],
        [RECIPE_ERROR_CODES.NAME_CONFLICT, 409],
      ];
      for (const [code, status] of codes) {
        AbvRecipe.saveRecipe.rejects(new RecipeError(code, 'raw'));
        // eslint-disable-next-line no-await-in-loop
        expect((await controller.replaceRecipe(ctx)).status, code).to.equal(status);
      }
    });

    it('answers a generic message for a data-layer code it does not know', async () => {
      ctx.data = payload({ revision: 1 });
      AbvRecipe.saveRecipe.rejects(new RecipeError(RECIPE_ERROR_CODES.RECIPE_REVISION_CHANGED, 'raw'));
      const response = await controller.replaceRecipe(ctx);
      expect(response.status).to.equal(500);
      expect(await bodyOf(response)).to.deep.equal({
        code: 'INTERNAL_ERROR', message: 'Unable to complete the recipe request',
      });
    });
  });

  describe('search vectors', () => {
    const swapArgs = () => postgrest.rpc.firstCall.args;
    const failed = () => ctx.log.warn.getCalls().filter((c) => c.args[0] === 'Custom recipe embedding failed');

    it('stores the vectors of the saved revision after a create, one row per phrasing', async () => {
      AbvRecipe.saveRecipe.resolves({ recipeId: ID, revision: 1 });
      await controller.createRecipe(ctx);
      expect(embeddingClient.createEmbeddings).to.have.been.calledOnce;
      expect(embeddingClient.createEmbeddings.firstCall.args[0]).to.have.length(3);
      expect(postgrest.rpc).to.have.been.calledOnce;
      const [rpcName, args] = swapArgs();
      expect(rpcName).to.equal('wrpc_swap_abv_recipe_embeddings');
      expect(args).to.include({
        p_recipe_id: ID, p_organization_id: ORG, p_owner_id: OWNER, p_revision: 1,
      });
      expect(args.p_rows).to.have.length(3);
    });

    it('embeds the new revision after a replace', async () => {
      ctx.data = payload({ revision: 3 });
      AbvRecipe.saveRecipe.resolves({ recipeId: ID, revision: 4 });
      await controller.replaceRecipe(ctx);
      expect(swapArgs()[1].p_revision).to.equal(4);
    });

    it('embeds name-only recipes too, so a later mode switch needs no repair', async () => {
      ctx.data = payload({ mode: 'name-only' });
      await controller.createRecipe(ctx);
      expect(postgrest.rpc).to.have.been.calledOnce;
    });

    it('still saves when the embedding fails, and logs the failure without recipe text', async () => {
      embeddingClient.createEmbeddings.rejects(new Error('429 Too Many Requests: my-recipe'));
      const response = await controller.createRecipe(ctx);
      expect(response.status).to.equal(201);
      expect(postgrest.rpc).to.not.have.been.called;
      expect(failed()).to.have.length(1);
      expect(failed()[0].args[1]).to.include({
        event: 'abv-recipe-embed-failed', orgId: ORG, recipeId: ID, revision: 1,
      });
      expect(JSON.stringify(ctx.log.warn.args)).to.not.contain('my-recipe');
    });

    it('still saves when storing the vectors fails', async () => {
      postgrest.rpc.resolves({ data: null, error: { code: '57014', message: 'timeout' } });
      expect((await controller.createRecipe(ctx)).status).to.equal(201);
      expect(failed()).to.have.length(1);
    });

    it('rejects a recipe with no usable phrasing before saving it', async () => {
      ctx.data = payload({ name: '---', description: '   ', searchHints: [] });
      const response = await controller.createRecipe(ctx);
      expect(response.status).to.equal(400);
      expect(await bodyOf(response)).to.include({ code: 'INVALID_RECIPE' });
      expect(AbvRecipe.saveRecipe).to.not.have.been.called;
      expect(embeddingClient.createEmbeddings).to.not.have.been.called;
    });

    it('leaves the vectors to the newer save when the revision changed meanwhile', async () => {
      postgrest.rpc.resolves({ data: null, error: { code: 'PT409', message: 'changed' } });
      await controller.createRecipe(ctx);
      expect(ctx.log.info.getCalls().filter((c) => c.args[0].includes('newer revision')))
        .to.have.length(1);
      expect(failed()).to.have.length(0);
    });

    it('does not embed anything when the save itself fails', async () => {
      AbvRecipe.saveRecipe.rejects(new RecipeError(RECIPE_ERROR_CODES.NAME_CONFLICT, 'x'));
      await controller.createRecipe(ctx);
      expect(embeddingClient.createEmbeddings).to.not.have.been.called;
    });
  });

  describe('deleteRecipe', () => {
    it('deletes the callers recipe', async () => {
      const response = await controller.deleteRecipe(ctx);
      expect(response.status).to.equal(204);
      expect(AbvRecipe.removeRecipe).to.have.been.calledOnceWith({
        organizationId: ORG, ownerId: OWNER, recipeId: ID,
      });
    });

    it('answers the same 404 when nothing was deleted', async () => {
      AbvRecipe.removeRecipe.resolves(false);
      const response = await controller.deleteRecipe(ctx);
      expect(response.status).to.equal(404);
      expect((await bodyOf(response)).code).to.equal('RECIPE_NOT_FOUND');
    });
  });

  it('answers 500 without leaking the error and logs it', async () => {
    AbvRecipe.listByOwner.rejects(new Error('connection string postgres://secret'));
    const response = await controller.listRecipes(ctx);
    expect(response.status).to.equal(500);
    expect(JSON.stringify(await bodyOf(response))).to.not.contain('secret');
    expect(ctx.log.error).to.have.been.calledOnce;
  });
});
