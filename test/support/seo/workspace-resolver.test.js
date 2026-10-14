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

/* eslint-disable max-len -- test fixtures and assertion messages are clearer on one line */

import { use, expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';
import {
  SEO_WORKSPACE_OVERRIDES, resolveSeoWorkspace,
} from '../../../src/support/seo/workspace-resolver.js';

use(sinonChai);

const DEMO_ORG = 'ab77da71-d537-488f-a884-f95ccaf00ca3';
const DEMO_WORKSPACE = '50a9f60b-0922-4531-9dc7-f80205d34766';
const org = (id) => ({ getSemrushWorkspaceId: () => id });

describe('seo workspace-resolver', () => {
  it('pins the single demo override', () => {
    expect(SEO_WORKSPACE_OVERRIDES).to.deep.equal({ [DEMO_ORG]: DEMO_WORKSPACE });
    expect(Object.isFrozen(SEO_WORKSPACE_OVERRIDES)).to.equal(true);
  });

  it('names the ABV MCP team as the owner and the Serenity migration as the removal trigger', async () => {
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(new URL('../../../src/support/seo/workspace-resolver.js', import.meta.url), 'utf8');
    expect(source).to.match(/ABV MCP team/).and.match(/migration to the Serenity plane/);
  });

  describe('resolution order and source', () => {
    it('1. answers the brand\'s own sub-workspace first (source brand), even for an org with an override and an org workspace', () => {
      expect(resolveSeoWorkspace(DEMO_ORG, { semrushSubWorkspaceId: 'sub' }, org('parent')))
        .to.deep.equal({ workspaceId: 'sub', source: 'brand' });
      expect(resolveSeoWorkspace('other-org', { semrushSubWorkspaceId: 'sub' }, org('parent')))
        .to.deep.equal({ workspaceId: 'sub', source: 'brand' });
      expect(resolveSeoWorkspace('other-org', { semrushSubWorkspaceId: 'sub' }, org(null)))
        .to.deep.equal({ workspaceId: 'sub', source: 'brand' });
      expect(resolveSeoWorkspace(DEMO_ORG, { semrushSubWorkspaceId: 'sub' }, null))
        .to.deep.equal({ workspaceId: 'sub', source: 'brand' });
    });

    it('2. then the override of the org (source override), while the org has no workspace of its own', () => {
      expect(resolveSeoWorkspace(DEMO_ORG, { semrushSubWorkspaceId: null }, org(null)))
        .to.deep.equal({ workspaceId: DEMO_WORKSPACE, source: 'override' });
      expect(resolveSeoWorkspace(DEMO_ORG, { semrushSubWorkspaceId: '' }, org('')))
        .to.deep.equal({ workspaceId: DEMO_WORKSPACE, source: 'override' });
      expect(resolveSeoWorkspace(DEMO_ORG, null, null)).to.deep.equal({ workspaceId: DEMO_WORKSPACE, source: 'override' });
      expect(resolveSeoWorkspace(DEMO_ORG, null, {})).to.deep.equal({ workspaceId: DEMO_WORKSPACE, source: 'override' });
    });

    it('matches the override case-insensitively', () => {
      expect(resolveSeoWorkspace(DEMO_ORG.toUpperCase(), null, null)).to.deep.equal({ workspaceId: DEMO_WORKSPACE, source: 'override' });
    });

    it('3. then the org workspace (source org)', () => {
      expect(resolveSeoWorkspace('other-org', { semrushSubWorkspaceId: null }, org('parent')))
        .to.deep.equal({ workspaceId: 'parent', source: 'org' });
      expect(resolveSeoWorkspace('other-org', { semrushSubWorkspaceId: '' }, org('parent')))
        .to.deep.equal({ workspaceId: 'parent', source: 'org' });
    });
  });

  describe('a sub-workspace that is the org\'s own workspace (a misconfiguration)', () => {
    it('is never the brand\'s own: resolution falls through to the org workspace (source org), so the brand narrowing applies', () => {
      expect(resolveSeoWorkspace('other-org', { semrushSubWorkspaceId: 'parent' }, org('parent')))
        .to.deep.equal({ workspaceId: 'parent', source: 'org' });
    });

    it('compares the two ids case-insensitively', () => {
      expect(resolveSeoWorkspace('other-org', { semrushSubWorkspaceId: 'PARENT-ws' }, org('parent-WS')))
        .to.deep.equal({ workspaceId: 'parent-WS', source: 'org' });
    });

    it('falls through the same way for an org with an override entry (the org\'s own workspace wins over the override)', () => {
      expect(resolveSeoWorkspace(DEMO_ORG, { semrushSubWorkspaceId: 'parent' }, org('parent')))
        .to.deep.equal({ workspaceId: 'parent', source: 'org' });
    });

    it('still honours a sub-workspace that differs from the org\'s', () => {
      expect(resolveSeoWorkspace('other-org', { semrushSubWorkspaceId: 'sub' }, org('parent')))
        .to.deep.equal({ workspaceId: 'sub', source: 'brand' });
    });
  });

  describe('the override retires itself once the org has a workspace of its own', () => {
    let log;
    let resolve;
    beforeEach(async () => {
      log = { warn: sinon.stub() };
      // A fresh module per test: the once-per-process warning is module state.
      ({ resolveSeoWorkspace: resolve } = await esmock('../../../src/support/seo/workspace-resolver.js', {}));
    });

    it('uses the org\'s workspace and ignores the override when both are set', () => {
      expect(resolve(DEMO_ORG, { semrushSubWorkspaceId: null }, org('parent'), { log }))
        .to.deep.equal({ workspaceId: 'parent', source: 'org' });
    });

    it('warns once per process that the override is to be removed, naming the org and never a workspace id', () => {
      for (let i = 0; i < 3; i += 1) {
        resolve(DEMO_ORG, { semrushSubWorkspaceId: null }, org('parent'), { log });
      }
      resolve(DEMO_ORG.toUpperCase(), null, org('parent'), { log });
      expect(log.warn).to.have.been.calledOnce;
      const [line] = log.warn.firstCall.args;
      expect(line).to.match(/^SEO_WORKSPACE_OVERRIDES entry ignored, remove it \{.*"event":"seo-workspace-override-redundant"/);
      expect(line).to.include(`"organizationId":"${DEMO_ORG}"`);
      expect(line).to.not.include('parent').and.not.include(DEMO_WORKSPACE);
    });

    it('does not warn while the override is the one in use, or for an org with no override', () => {
      resolve(DEMO_ORG, { semrushSubWorkspaceId: null }, org(null), { log });
      resolve('other-org', { semrushSubWorkspaceId: null }, org('parent'), { log });
      resolve(DEMO_ORG, { semrushSubWorkspaceId: 'sub' }, org('parent'), { log });
      expect(log.warn).to.not.have.been.called;
    });

    it('warns when a brand sub-workspace equal to the org workspace makes the override redundant too', () => {
      resolve(DEMO_ORG, { semrushSubWorkspaceId: 'parent' }, org('parent'), { log });
      expect(log.warn).to.have.been.calledOnce;
    });

    it('resolves the same without a logger', () => {
      expect(resolve(DEMO_ORG, null, org('parent'))).to.deep.equal({ workspaceId: 'parent', source: 'org' });
      expect(resolve(DEMO_ORG, null, org('parent'), { log: {} })).to.deep.equal({ workspaceId: 'parent', source: 'org' });
    });
  });

  it('returns null when nothing resolves', () => {
    expect(resolveSeoWorkspace('other-org', { semrushSubWorkspaceId: '' }, org(null))).to.equal(null);
    expect(resolveSeoWorkspace('other-org', null, {})).to.equal(null);
    expect(resolveSeoWorkspace(undefined, null, null)).to.equal(null);
  });
});
