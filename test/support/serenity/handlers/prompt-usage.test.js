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

  it('reports flat-mode brands as null without an upstream call', async () => {
    const listProjects = sinon.stub().resolves({ items: [project(6, 2)] });
    const result = await getOrgPromptUsage({ listProjects }, [
      { id: 'flat', semrushSubWorkspaceId: null },
      { id: 'sub', semrushSubWorkspaceId: 'ws-sub' },
    ]);
    expect(listProjects).to.have.been.calledOnceWithExactly('ws-sub');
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
});
