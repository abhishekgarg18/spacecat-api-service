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

import { expect } from 'chai';
import sinon from 'sinon';
import {
  clearOrgWorkspaceCache, familyOf, FAMILY_CACHE_MAX_ENTRIES, FAMILY_CACHE_TTL_MS, inFamily,
  linkedWorkspaceId, requireOrgWorkspace,
} from '../../../src/support/position-tracking/org-workspaces.js';

const PARENT = 'aaaaaaaa-1111-4222-8333-444444444444';
const CHILD = 'bbbbbbbb-1111-4222-8333-444444444444';
const OTHER = 'cccccccc-1111-4222-8333-444444444444';
const org = (linked) => ({ getSemrushWorkspaceId: () => linked });

describe('position-tracking org-workspaces', () => {
  beforeEach(() => clearOrgWorkspaceCache());

  it('reads the linked workspace from the organization, or null', () => {
    expect(linkedWorkspaceId(org(` ${PARENT} `))).to.equal(PARENT);
    for (const none of [org(null), org(''), org(7), {}, null, undefined]) {
      expect(linkedWorkspaceId(none)).to.equal(null);
    }
  });

  it('counts the parent and its direct children as the family, ignoring case', () => {
    expect(inFamily(PARENT, { id: PARENT.toUpperCase(), parentId: null })).to.equal(true);
    expect(inFamily(PARENT, { id: CHILD, parentId: PARENT.toUpperCase() })).to.equal(true);
    expect(inFamily(PARENT, { id: OTHER, parentId: CHILD })).to.equal(false);
    expect(inFamily(PARENT, { id: OTHER, parentId: null })).to.equal(false);
    expect(inFamily(PARENT, { parentId: null })).to.equal(false);
    expect(inFamily(PARENT, null)).to.equal(false);
  });

  it('reduces a list to the family, the parent first, and nothing without a parent', () => {
    const list = [
      { id: CHILD, parentId: PARENT },
      { id: OTHER, parentId: null },
      { id: PARENT, parentId: null },
    ];
    expect(familyOf(PARENT, list).map((w) => w.id)).to.deep.equal([PARENT, CHILD]);
    expect(familyOf(null, list)).to.deep.equal([]);
  });

  it('accepts the linked workspace without asking for the list', async () => {
    const listWorkspaces = sinon.stub().rejects(new Error('must not be called'));
    await requireOrgWorkspace({
      organization: org(PARENT), workspaceId: PARENT.toUpperCase(), listWorkspaces,
    });
    expect(listWorkspaces).not.to.have.been.called;
  });

  it('remembers a confirmed child for a while, and only a confirmed one', async () => {
    const listWorkspaces = sinon.stub().resolves([{ id: CHILD, parentId: PARENT }]);
    const check = (workspaceId, now) => requireOrgWorkspace({
      organization: org(PARENT), workspaceId, listWorkspaces, now,
    });
    await check(CHILD, 1000);
    await check(CHILD, 1000 + FAMILY_CACHE_TTL_MS - 1);
    expect(listWorkspaces).to.have.been.calledOnce;
    await check(CHILD, 1000 + FAMILY_CACHE_TTL_MS);
    expect(listWorkspaces).to.have.been.calledTwice;
    const refused = await check(OTHER, 2000).catch((e) => e);
    expect(refused).to.include({ status: 404, code: 'workspaceNotInOrganization' });
    await check(OTHER, 2000).catch(() => {});
    expect(listWorkspaces).to.have.callCount(4);
  });

  it('remembers a child for its own parent only: another organization asks again', async () => {
    const OTHER_PARENT = 'dddddddd-1111-4222-8333-444444444444';
    await requireOrgWorkspace({
      organization: org(PARENT),
      workspaceId: CHILD,
      listWorkspaces: sinon.stub().resolves([{ id: CHILD, parentId: PARENT }]),
      now: 1000,
    });
    // The same workspace under an organization linked elsewhere: not its child.
    const listWorkspaces = sinon.stub().resolves([{ id: CHILD, parentId: PARENT }]);
    const refused = await requireOrgWorkspace({
      organization: org(OTHER_PARENT), workspaceId: CHILD, listWorkspaces, now: 1001,
    }).catch((e) => e);
    expect(listWorkspaces).to.have.been.calledOnce;
    expect(refused).to.include({ status: 404, code: 'workspaceNotInOrganization' });
  });

  it('serves a second caller from the remembered family, without their workspace list', async () => {
    await requireOrgWorkspace({
      organization: org(PARENT),
      workspaceId: CHILD,
      listWorkspaces: sinon.stub().resolves([{ id: CHILD, parentId: PARENT }]),
      now: 1000,
    });
    // This caller has no role in the child; whether they may read it is Semrush's answer.
    const listWorkspaces = sinon.stub().resolves([]);
    await requireOrgWorkspace({
      organization: org(PARENT), workspaceId: CHILD, listWorkspaces, now: 1001,
    });
    expect(listWorkspaces).not.to.have.been.called;
  });

  it('refuses everything for an organization without a linked workspace', async () => {
    const listWorkspaces = sinon.stub().resolves([]);
    const refused = await requireOrgWorkspace({
      organization: org(null), workspaceId: PARENT, listWorkspaces,
    }).catch((e) => e);
    expect(refused).to.include({ status: 404, code: 'workspaceNotLinked' });
    expect(listWorkspaces).not.to.have.been.called;
  });

  it('keeps the remembered memberships bounded, dropping the oldest', async () => {
    const many = Array.from({ length: FAMILY_CACHE_MAX_ENTRIES + 1 }, (_, i) => ({
      id: `child-${i}`, parentId: PARENT,
    }));
    familyOf(PARENT, many, 1000);
    const listWorkspaces = sinon.stub().resolves([{ id: 'child-0', parentId: PARENT }]);
    // The newest is still remembered; the oldest was dropped and is asked for again.
    await requireOrgWorkspace({
      organization: org(PARENT), workspaceId: `child-${FAMILY_CACHE_MAX_ENTRIES}`, listWorkspaces, now: 1001,
    });
    expect(listWorkspaces).not.to.have.been.called;
    await requireOrgWorkspace({
      organization: org(PARENT), workspaceId: 'child-0', listWorkspaces, now: 1001,
    });
    expect(listWorkspaces).to.have.been.calledOnce;
  });
});
