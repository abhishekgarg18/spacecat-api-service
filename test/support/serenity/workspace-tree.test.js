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

import { expect } from 'chai';
import sinon from 'sinon';
import {
  readWorkspaceTree, validateStoredWorkspaceId,
} from '../../../src/support/serenity/workspace-tree.js';
import { WorkspaceTreeError } from '../../../src/support/serenity/workspace-tree-error.js';
import { SerenityTransportError } from '../../../src/support/serenity/serenity-transport-error.js';
import workspaceTreeFixture from '../../fixtures/serenity/workspace-tree.js';

describe('CT-TREE workspace reader', () => {
  let sandbox;
  let fixture;
  let transport;
  let options;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    fixture = workspaceTreeFixture();
    transport = { listWorkspaceFamily: sandbox.stub().resolves(fixture.family) };
    options = { transport };
  });

  afterEach(() => sandbox.restore());

  it('reads titles and hierarchy from the bound family, hiding root and vendor metadata', async () => {
    const tree = await readWorkspaceTree(fixture.organization, options);
    expect(tree).to.deep.equal(fixture.expected);
    sinon.assert.calledOnceWithExactly(transport.listWorkspaceFamily, fixture.root);
    expect(JSON.stringify(tree)).not.to.include('Hidden root');
    expect(JSON.stringify(tree)).not.to.include('owner');
    expect(validateStoredWorkspaceId(tree, fixture.nested)).to.deep.equal(tree.workspaces[1]);
  });

  it('accepts a root-only family as an empty descendant tree', async () => {
    transport.listWorkspaceFamily.resolves([fixture.family[1]]);
    expect(await readWorkspaceTree(fixture.organization, options)).to.deep.equal({
      rootWorkspaceId: fixture.root, complete: true, workspaces: [],
    });
  });

  it('canonicalizes UUID case without admitting the root as a descendant', async () => {
    const upperRoot = 'AAAAAAAA-0000-4000-8000-000000000001';
    const root = upperRoot.toLowerCase();
    fixture.organization.getSemrushWorkspaceId = () => upperRoot;
    transport.listWorkspaceFamily.resolves([
      { id: upperRoot }, { id: fixture.child, parent_id: upperRoot, title: 'Child' },
    ]);
    const tree = await readWorkspaceTree(fixture.organization, options);
    sinon.assert.calledOnceWithExactly(transport.listWorkspaceFamily, root);
    expect(tree.workspaces).to.deep.equal([
      { id: fixture.child, parentId: root, title: 'Child' },
    ]);
    expect(() => validateStoredWorkspaceId(tree, upperRoot))
      .to.throw(WorkspaceTreeError, 'STORED_WORKSPACE_ID_IS_ROOT');
  });

  [undefined, null, '', 'not-a-workspace'].forEach((binding) => {
    it(`rejects invalid organization binding ${binding} before any upstream read`, async () => {
      fixture.organization.getSemrushWorkspaceId = () => binding;
      await expect(readWorkspaceTree(fixture.organization, options))
        .to.be.rejectedWith(WorkspaceTreeError, 'ORGANIZATION_WORKSPACE_BINDING_MISSING');
      sinon.assert.notCalled(transport.listWorkspaceFamily);
    });
  });

  it('distinguishes upstream hierarchy failure from a missing stored ID and redacts it', async () => {
    transport.listWorkspaceFamily.rejects(new Error('credential and foreign title'));
    await expect(readWorkspaceTree(fixture.organization, options))
      .to.be.rejectedWith(WorkspaceTreeError, 'WORKSPACE_HIERARCHY_UNAVAILABLE');
  });

  [401, 403, 429, 500, 504].forEach((status) => {
    it(`preserves hierarchy status ${status} without retaining unsafe transport details`, async () => {
      const upstream = new SerenityTransportError(status, 'private', { private: 'vendor body' });
      transport.listWorkspaceFamily.rejects(upstream);
      await expect(readWorkspaceTree(fixture.organization, options))
        .to.be.rejected.then((error) => {
          expect(error.code).to.equal('WORKSPACE_HIERARCHY_UNAVAILABLE');
          expect(error.upstreamStatus).to.equal(status);
          expect(JSON.stringify(error)).not.to.include('private');
          expect(JSON.stringify(error)).not.to.include('vendor body');
        });
    });
  });

  const invalidFamilies = {
    'null response': () => null,
    'legacy items envelope': (f) => ({ items: f.family }),
    'empty response': () => [],
    'root absent': (f) => [f.family[0], f.family[2]],
    'duplicate ID': (f) => [...f.family, f.family[0]],
    'invalid ID': (f) => [...f.family, { id: 'invalid', parent_id: f.root }],
    'missing parent': (f) => [f.family[1], { ...f.family[2], parent_id: undefined }],
    'missing title': (f) => [f.family[1], { ...f.family[2], title: undefined }],
    'blank title': (f) => [f.family[1], { ...f.family[2], title: ' \t ' }],
    'non-string title': (f) => [f.family[1], { ...f.family[2], title: 42 }],
    'foreign parent': (f) => [
      f.family[1], { ...f.family[2], parent_id: f.foreign },
    ],
    'self cycle': (f) => [
      f.family[1], { ...f.family[2], parent_id: f.child },
    ],
    'disconnected cycle': (f) => [
      f.family[1], { ...f.family[2], parent_id: f.nested }, f.family[0],
    ],
  };
  Object.entries(invalidFamilies).forEach(([label, makeFamily]) => {
    it(`rejects ${label} instead of returning a partial tree`, async () => {
      transport.listWorkspaceFamily.resolves(makeFamily(fixture));
      await expect(readWorkspaceTree(fixture.organization, options))
        .to.be.rejectedWith(WorkspaceTreeError, 'WORKSPACE_HIERARCHY_INVALID');
    });
  });

  it('distinguishes invalid, root and foreign-or-missing stored IDs', async () => {
    const tree = await readWorkspaceTree(fixture.organization, options);
    for (const id of [null, undefined, '', 'malformed']) {
      expect(() => validateStoredWorkspaceId(tree, id))
        .to.throw(WorkspaceTreeError, 'STORED_WORKSPACE_ID_INVALID');
    }
    expect(() => validateStoredWorkspaceId(tree, fixture.root))
      .to.throw(WorkspaceTreeError, 'STORED_WORKSPACE_ID_IS_ROOT');
    for (const id of [fixture.foreign, '00000000-0000-4000-8000-000000000099']) {
      expect(() => validateStoredWorkspaceId(tree, id))
        .to.throw(WorkspaceTreeError, 'STORED_WORKSPACE_ID_FOREIGN_OR_MISSING');
    }
  });
});
