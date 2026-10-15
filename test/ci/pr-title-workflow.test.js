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

import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect } from 'chai';
import sinon from 'sinon';
import yaml from 'js-yaml';

describe('Edited PR title workflow', () => {
  let workflow;
  let check;
  let sandbox;
  let core;

  before(() => {
    workflow = yaml.load(readFileSync(
      new URL('../../.github/workflows/pr-title.yaml', import.meta.url),
      'utf8',
    ));
    [check] = workflow.jobs['validate-pr-title'].steps;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    core = { info: sandbox.stub(), setFailed: sandbox.stub() };
  });

  afterEach(() => sandbox.restore());

  const validate = (title) => runInNewContext(check.with.script, {
    context: { payload: { pull_request: { title } } },
    core,
  });

  it('uses GitHub-owned validation without widening permissions or heavy triggers', () => {
    expect(check.uses).to.match(/^actions\/github-script@/);
    expect(workflow.permissions).to.deep.equal({ 'pull-requests': 'read' });
    expect(workflow.on).to.deep.equal({ pull_request: { types: ['edited'] } });
  });

  [
    'feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert',
  ].forEach((type) => {
    it(`validates a conventional ${type} title`, () => {
      validate(`${type}: restore targeting`);
      sinon.assert.notCalled(core.setFailed);
      sinon.assert.calledOnce(core.info);
    });
  });

  ['fix(api): restore targeting', 'feat!: change contract', 'fix(api)!: change contract'].forEach((title) => {
    it(`accepts scoped/breaking title ${title}`, () => {
      validate(title);
      sinon.assert.notCalled(core.setFailed);
      sinon.assert.calledOnce(core.info);
    });
  });

  ['', undefined, 'restore targeting', 'unknown: restore targeting', 'fix:'].forEach((title) => {
    it(`rejects malformed title ${JSON.stringify(title)}`, () => {
      validate(title);
      sinon.assert.calledOnce(core.setFailed);
      sinon.assert.notCalled(core.info);
    });
  });

  it('treats executable-looking title text as data, not script interpolation', () => {
    validate('fix: "); throw new Error("injected"); //');
    sinon.assert.notCalled(core.setFailed);
    sinon.assert.calledOnce(core.info);
  });

  it('retains the main CI validation and bundle gates', () => {
    const ci = yaml.load(readFileSync(
      new URL('../../.github/workflows/ci.yaml', import.meta.url),
      'utf8',
    ));
    expect(ci.jobs.ci.with).to.include({
      'validate-pr-title': true,
      'docs-lint': true,
      'it-postgres': true,
      'bundle-build': true,
    });
  });
});
