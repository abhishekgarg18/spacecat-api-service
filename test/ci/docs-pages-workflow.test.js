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

const MAIN = 'refs/heads/main';
const SHA_PIN = /@[0-9a-f]{40} # v\d+\.\d+\.\d+$/;
// A GitHub Actions `${{ }}` expression, built without a curly-in-string literal.
const ghExpr = (body) => `\${{ ${body} }}`;

describe('API docs GitHub Pages workflow', () => {
  let source;
  let workflow;
  let check;
  let sandbox;
  let core;
  let getPages;

  before(() => {
    source = readFileSync(
      new URL('../../.github/workflows/docs-pages.yaml', import.meta.url),
      'utf8',
    );
    workflow = yaml.load(source);
    check = workflow.jobs['pages-status'].steps.find((step) => step.id === 'check');
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    core = {
      setOutput: sandbox.stub(),
      setFailed: sandbox.stub(),
      warning: sandbox.stub(),
      info: sandbox.stub(),
    };
    getPages = sandbox.stub();
  });

  afterEach(() => sandbox.restore());

  // actions/github-script runs the script as the body of an async function.
  const runCheck = ({ eventName = 'push', ref = MAIN } = {}) => runInNewContext(
    `(async () => {\n${check.with.script}\n})()`,
    {
      context: { eventName, ref, repo: { owner: 'Adobe-AEM-Sites', repo: 'spacecat-api-service' } },
      core,
      github: { rest: { repos: { getPages } } },
    },
  );

  const enabledPages = (overrides = {}) => getPages.resolves({
    data: {
      build_type: 'workflow',
      public: false,
      html_url: 'https://example.pages.github.io/',
      ...overrides,
    },
  });

  const notFound = () => getPages.rejects(Object.assign(new Error('Not Found'), { status: 404 }));

  describe('pages-status check', () => {
    it('enables deploy on main when Pages is private and sourced from Actions', async () => {
      enabledPages();
      await runCheck();
      sinon.assert.calledOnceWithExactly(getPages, {
        owner: 'Adobe-AEM-Sites',
        repo: 'spacecat-api-service',
      });
      sinon.assert.calledOnceWithExactly(core.setOutput, 'enabled', 'true');
      sinon.assert.notCalled(core.setFailed);
      sinon.assert.notCalled(core.warning);
    });

    it('enables deploy on a workflow_dispatch of main', async () => {
      enabledPages();
      await runCheck({ eventName: 'workflow_dispatch' });
      sinon.assert.calledOnceWithExactly(core.setOutput, 'enabled', 'true');
      sinon.assert.notCalled(core.setFailed);
    });

    it('warns without failing on push when Pages is not enabled', async () => {
      notFound();
      await runCheck();
      sinon.assert.calledOnceWithExactly(core.setOutput, 'enabled', 'false');
      sinon.assert.notCalled(core.setFailed);
      sinon.assert.calledOnceWithMatch(core.warning, /not enabled.*GitHub Actions.*Skipping deploy/);
    });

    it('fails a workflow_dispatch of main when Pages is not enabled', async () => {
      notFound();
      await runCheck({ eventName: 'workflow_dispatch' });
      sinon.assert.calledOnceWithExactly(core.setOutput, 'enabled', 'false');
      sinon.assert.calledOnceWithMatch(core.setFailed, /not enabled.*Settings -> Pages -> Source/);
      sinon.assert.notCalled(core.warning);
    });

    it('only warns on a workflow_dispatch of another ref when Pages is not enabled', async () => {
      notFound();
      await runCheck({ eventName: 'workflow_dispatch', ref: 'refs/heads/feature' });
      sinon.assert.calledOnceWithExactly(core.setOutput, 'enabled', 'false');
      sinon.assert.notCalled(core.setFailed);
      sinon.assert.calledOnce(core.warning);
    });

    it('refuses a branch-sourced Pages site', async () => {
      enabledPages({ build_type: 'legacy' });
      await runCheck({ eventName: 'workflow_dispatch' });
      sinon.assert.calledOnceWithExactly(core.setOutput, 'enabled', 'false');
      sinon.assert.calledOnceWithMatch(core.setFailed, /source is "legacy", not "workflow"/);
    });

    [true, undefined].forEach((visibility) => {
      it(`refuses a Pages site whose public flag is ${visibility}`, async () => {
        enabledPages({ public: visibility });
        await runCheck();
        sinon.assert.calledOnceWithExactly(core.setOutput, 'enabled', 'false');
        sinon.assert.notCalled(core.setFailed);
        sinon.assert.calledOnceWithMatch(core.warning, /visibility is not private/);
      });
    });

    it('fails a workflow_dispatch of main when the Pages site is public', async () => {
      enabledPages({ public: true });
      await runCheck({ eventName: 'workflow_dispatch' });
      sinon.assert.calledOnceWithExactly(core.setOutput, 'enabled', 'false');
      sinon.assert.calledOnceWithMatch(core.setFailed, /visibility is not private/);
    });

    const assertBuildOnly = () => {
      sinon.assert.calledOnceWithExactly(core.setOutput, 'enabled', 'false');
      sinon.assert.notCalled(core.setFailed);
      sinon.assert.calledOnceWithMatch(core.warning, /nothing deployed/);
    };

    it('builds without deploying on a workflow_dispatch of another branch', async () => {
      enabledPages();
      await runCheck({ eventName: 'workflow_dispatch', ref: 'refs/heads/feature' });
      assertBuildOnly();
    });

    it('builds without deploying on a pull request', async () => {
      enabledPages();
      await runCheck({ eventName: 'pull_request', ref: 'refs/pull/542/merge' });
      assertBuildOnly();
    });

    it('propagates Pages API errors other than 404', async () => {
      getPages.rejects(Object.assign(new Error('Forbidden'), { status: 403 }));
      const error = await runCheck().then(() => null, (e) => e);
      expect(error).to.have.property('status', 403);
      sinon.assert.notCalled(core.setOutput);
    });
  });

  describe('workflow shape', () => {
    it('triggers on spec changes on main, on edits to itself, and on demand', () => {
      expect(workflow.on.push).to.deep.equal({
        branches: ['main'],
        paths: [
          'docs/openapi/**',
          'package.json',
          'package-lock.json',
          '.github/workflows/docs-pages.yaml',
        ],
      });
      expect(workflow.on.pull_request).to.deep.equal({
        paths: ['.github/workflows/docs-pages.yaml'],
      });
      expect(workflow.on).to.have.property('workflow_dispatch');
    });

    it('grants no default permissions and least privilege per job', () => {
      expect(workflow.permissions).to.deep.equal({});
      expect(workflow.jobs.build.permissions).to.deep.equal({ contents: 'read' });
      expect(workflow.jobs['pages-status'].permissions).to.deep.equal({ pages: 'read' });
      expect(workflow.jobs.deploy.permissions).to.deep.equal({
        pages: 'write',
        'id-token': 'write',
      });
    });

    it('deploys only from main, only when Pages is ready, one deployment at a time', () => {
      const { deploy } = workflow.jobs;
      expect(deploy.needs).to.deep.equal(['build', 'pages-status']);
      expect(deploy.if).to.equal(
        "github.ref == 'refs/heads/main' && needs.pages-status.outputs.enabled == 'true'",
      );
      expect(deploy.environment.name).to.equal('github-pages');
      expect(deploy.concurrency).to.deep.equal({ group: 'pages', 'cancel-in-progress': false });
      expect(workflow.jobs['pages-status'].outputs.enabled).to.equal(ghExpr('steps.check.outputs.enabled'));
    });

    it('lints and builds with the package.json scripts before uploading', () => {
      const { steps } = workflow.jobs.build;
      const indexOf = (predicate) => steps.findIndex(predicate);
      const lint = indexOf((step) => /npm run docs:lint/.test(step.run || ''));
      const build = indexOf((step) => /npm run docs:build/.test(step.run || ''));
      const upload = indexOf((step) => /upload-pages-artifact/.test(step.uses || ''));
      expect(lint).to.be.greaterThan(-1);
      expect(build).to.be.greaterThan(lint);
      expect(upload).to.be.greaterThan(build);
      expect(steps[build].run).to.include('cp docs/index.html "$SITE_DIR/index.html"');
      expect(steps[build].env.SITE_DIR).to.equal(`${ghExpr('runner.temp')}/site`);
      expect(steps[upload].with.path).to.equal(`${ghExpr('runner.temp')}/site`);
    });

    it('pins every action to a full commit SHA with its version tag', () => {
      const uses = source.split('\n').filter((line) => /^\s*(-\s+)?uses:/.test(line));
      expect(uses).to.have.length(5);
      uses.forEach((line) => expect(line).to.match(SHA_PIN));
    });
  });
});
