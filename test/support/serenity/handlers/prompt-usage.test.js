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
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import { getOrgPromptUsage } from '../../../../src/support/serenity/handlers/prompt-usage.js';

use(chaiAsPromised);
use(sinonChai);

function project(promptsCount, modelsCount, { location = 2840, language = 'en' } = {}) {
  return {
    settings: {
      ai: {
        location: location === null ? null : { id: location },
        language: { name: language },
        ...(promptsCount === undefined ? {} : { prompts_count: promptsCount }),
        ...(modelsCount === undefined ? {} : { models_stats: { models_count: modelsCount } }),
      },
    },
  };
}

describe('serenity prompt-usage handler', () => {
  it('sums library size across sub-workspace brands', async () => {
    const listProjects = sinon.stub();
    listProjects.withArgs('ws-a').resolves({
      items: [project(320, 5), project(10, 2, { language: 'de' })],
    });
    listProjects.withArgs('ws-b').resolves({ items: [project(0, 0)] });
    const result = await getOrgPromptUsage({ listProjects }, [
      { id: 'a', semrushSubWorkspaceId: 'ws-a' },
      { id: 'b', semrushSubWorkspaceId: 'ws-b' },
    ]);
    expect(result).to.deep.equal({
      totalPrompts: 69,
      brands: [{ brandId: 'a', prompts: 69 }, { brandId: 'b', prompts: 0 }],
    });
  });

  it('skips unconvertible and unresolvable markets, nulling a brand with none counted', async () => {
    const listProjects = sinon.stub();
    listProjects.withArgs('ws-a').resolves({
      items: [project(12, 3), project(8, undefined), project(50, 5, { location: null })],
    });
    listProjects.withArgs('ws-b').resolves({ items: [project(undefined, 4)] });
    const result = await getOrgPromptUsage({ listProjects }, [
      { id: 'a', semrushSubWorkspaceId: 'ws-a' },
      { id: 'b', semrushSubWorkspaceId: 'ws-b' },
    ]);
    expect(result.totalPrompts).to.equal(4);
    expect(result.brands).to.deep.equal([
      { brandId: 'a', prompts: 4 },
      { brandId: 'b', prompts: null },
    ]);
  });

  it('counts sub-national projects too, without a Semrush location search (LLMO-10149)', async () => {
    const iowa = project(10, 2, { location: null });
    iowa.settings.ai.location = { id: null, name: 'Iowa, United States' };
    iowa.settings.ai.country = { code: 'us' };
    const transport = {
      listProjects: sinon.stub().resolves({
        items: [project(8, 2), project(6, 2, { location: 21145 }), iowa],
      }),
      searchLocations: sinon.stub().rejects(new Error('must not be called')),
    };
    const result = await getOrgPromptUsage(transport, [{ id: 'a', semrushSubWorkspaceId: 'ws-a' }]);
    expect(result.totalPrompts).to.equal(12);
    expect(transport.searchLocations).not.to.have.been.called;
  });

  it('reports flat-mode brands as null without an upstream call', async () => {
    const listProjects = sinon.stub().resolves({ items: [project(6, 2)] });
    const result = await getOrgPromptUsage({ listProjects }, [
      { id: 'flat', semrushSubWorkspaceId: null },
      { id: 'sub', semrushSubWorkspaceId: 'ws-sub' },
    ]);
    expect(listProjects).to.have.been.calledOnceWithExactly('ws-sub', { page: 1, limit: 100 });
    expect(result).to.deep.equal({
      totalPrompts: 3,
      brands: [{ brandId: 'flat', prompts: null }, { brandId: 'sub', prompts: 3 }],
    });
  });

  it('returns a zero total for an org with only flat-mode brands', async () => {
    const listProjects = sinon.stub();
    const result = await getOrgPromptUsage({ listProjects }, [
      { id: 'flat', semrushSubWorkspaceId: null },
    ]);
    expect(listProjects).to.not.have.been.called;
    expect(result).to.deep.equal({ totalPrompts: 0, brands: [{ brandId: 'flat', prompts: null }] });
  });

  it('nulls a failed brand and logs it while the rest still count', async () => {
    const log = { warn: sinon.spy() };
    const listProjects = sinon.stub();
    listProjects.withArgs('ws-bad').rejects(new Error('boom'));
    listProjects.withArgs('ws-ok').resolves({ items: [project(4, 1)] });
    const result = await getOrgPromptUsage({ listProjects }, [
      { id: 'bad', semrushSubWorkspaceId: 'ws-bad' },
      { id: 'ok', semrushSubWorkspaceId: 'ws-ok' },
    ], log);
    expect(result).to.deep.equal({
      totalPrompts: 4,
      brands: [{ brandId: 'bad', prompts: null }, { brandId: 'ok', prompts: 4 }],
    });
    expect(log.warn).to.have.been.calledOnce;
    expect(log.warn.firstCall.args[1]).to.include({ brandId: 'bad', workspaceId: 'ws-bad', error: 'boom' });
  });

  it('rethrows the first error when every sub-workspace brand fails', async () => {
    const err = new Error('upstream down');
    const listProjects = sinon.stub().rejects(err);
    await expect(getOrgPromptUsage({ listProjects }, [
      { id: 'a', semrushSubWorkspaceId: 'ws-a' },
      { id: 'flat', semrushSubWorkspaceId: null },
    ])).to.be.rejectedWith(err);
  });

  describe('shared v2 workspaces', () => {
    const root = '11111111-1111-4111-8111-111111111111';
    const shared = '22222222-2222-4222-8222-222222222222';
    const other = '33333333-3333-4333-8333-333333333333';
    const brandA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const brandB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const projectA = 'aaaaaaaa-1111-4111-8111-111111111111';
    const projectB = 'bbbbbbbb-1111-4111-8111-111111111111';
    const projectOther = 'cccccccc-1111-4111-8111-111111111111';
    let sandbox;
    let transport;
    let mappings;
    let mappingError;
    let options;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      mappings = [
        {
          brand_id: brandA,
          semrush_workspace_id: shared,
          semrush_project_id: projectA,
          deleted_at: null,
        },
        {
          brand_id: brandB,
          semrush_workspace_id: shared,
          semrush_project_id: projectB,
          deleted_at: null,
        },
        {
          brand_id: brandA,
          semrush_workspace_id: other,
          semrush_project_id: projectOther,
          deleted_at: null,
        },
        {
          brand_id: brandA,
          semrush_workspace_id: shared,
          semrush_project_id: 'dddddddd-1111-4111-8111-111111111111',
          deleted_at: '2026-01-01T00:00:00Z',
        },
      ];
      mappingError = null;
      transport = {
        listWorkspaceFamily: sandbox.stub().resolves([
          { id: root, title: 'Root', parent_id: null },
          { id: shared, title: 'Shared', parent_id: root },
          { id: other, title: 'Other', parent_id: root },
        ]),
        getWorkspaceRole: sandbox.stub().resolves({ role: 'role/workspace/editor' }),
        listProjects: sandbox.stub(),
      };
      transport.listProjects.withArgs(shared).resolves({
        items: [
          { ...project(6, 2), id: projectA },
          { ...project(14, 2), id: projectB },
          { ...project(999, 1), id: 'dddddddd-1111-4111-8111-111111111111' },
        ],
      });
      transport.listProjects.withArgs(other).resolves({
        items: [{ ...project(25, 5), id: projectOther }],
      });
      options = {
        serenityV2: true,
        organization: { getSemrushWorkspaceId: () => root },
        context: {
          dataAccess: {
            services: {
              postgrestClient: {
                from: sandbox.stub().callsFake(() => {
                  const filters = {};
                  return {
                    select() { return this; },
                    eq(key, value) {
                      filters[key] = value;
                      return this;
                    },
                    is(key, value) {
                      filters[key] = value;
                      return this;
                    },
                    then(resolve, reject) {
                      return Promise.resolve({
                        data: mappings.filter((row) => Object.entries(filters)
                          .every(([key, value]) => row[key] === value)),
                        error: mappingError,
                      }).then(resolve, reject);
                    },
                  };
                }),
              },
            },
          },
        },
      };
    });

    afterEach(() => sandbox.restore());

    it('sums only live owned projects across shared workspaces without v1 bindings', async () => {
      const result = await getOrgPromptUsage(transport, [
        { id: brandA, semrushSubWorkspaceId: null },
        { id: brandB, semrushSubWorkspaceId: shared },
      ], undefined, options);

      expect(result).to.deep.equal({
        totalPrompts: 15,
        brands: [{ brandId: brandA, prompts: 8 }, { brandId: brandB, prompts: 7 }],
      });
      expect(transport.getWorkspaceRole).to.have.been.calledWithExactly(shared);
      expect(transport.getWorkspaceRole).to.have.been.calledWithExactly(other);
      expect(transport.listProjects).not.to.have.been.calledWith(root);
    });

    it('counts a v2 brand\'s sub-national project without a location search (LLMO-10149)', async () => {
      const iowa = { ...project(10, 2), id: projectA };
      iowa.settings = {
        ...iowa.settings,
        ai: {
          ...iowa.settings.ai,
          location: { id: null, name: 'Iowa, United States' },
          country: { code: 'us' },
        },
      };
      transport.listProjects.withArgs(shared).resolves({
        items: [iowa, { ...project(14, 2), id: projectB }],
      });
      transport.searchLocations = sandbox.stub().rejects(new Error('must not be called'));

      const result = await getOrgPromptUsage(transport, [
        { id: brandA, semrushSubWorkspaceId: null },
      ], undefined, options);

      // 10 / 2 for the sub-national project, plus 25 / 5 for the brand's other project.
      expect(result.brands).to.deep.equal([{ brandId: brandA, prompts: 10 }]);
      expect(transport.searchLocations).not.to.have.been.called;
    });

    it('surfaces unavailable mapping storage rather than reporting a zero total', async () => {
      mappingError = { message: 'storage unavailable' };
      const error = await getOrgPromptUsage(transport, [
        { id: brandA, semrushSubWorkspaceId: null },
      ], undefined, options).catch((e) => e);

      expect(error.status).to.equal(503);
      expect(transport.listProjects).not.to.have.been.called;
    });

    it('returns null for an unmapped v2 brand without reading its legacy workspace', async () => {
      mappings = [];
      const result = await getOrgPromptUsage(transport, [
        { id: brandA, semrushSubWorkspaceId: shared },
      ], undefined, options);

      expect(result).to.deep.equal({
        totalPrompts: 0, brands: [{ brandId: brandA, prompts: null }],
      });
      expect(transport.getWorkspaceRole).not.to.have.been.called;
      expect(transport.listProjects).not.to.have.been.called;
    });

    it('refuses a root mapping before upstream project reads', async () => {
      mappings[0].semrush_workspace_id = root;
      const error = await getOrgPromptUsage(transport, [
        { id: brandA, semrushSubWorkspaceId: null },
      ], undefined, options).catch((e) => e);

      expect(error.status).to.equal(409);
      expect(transport.listProjects).not.to.have.been.called;
    });
  });
});
