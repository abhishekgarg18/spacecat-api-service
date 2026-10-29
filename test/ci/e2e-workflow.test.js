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
import { expect } from 'chai';
import yaml from 'js-yaml';

const actionExpression = (value) => `\${{ ${value} }}`;

describe('Live e2e workflow contract', () => {
  const workflow = yaml.load(readFileSync(
    new URL('../../.github/workflows/e2e-tests.yaml', import.meta.url),
    'utf8',
  ));
  const job = workflow.jobs['e2e-tests'];

  function environments(eventName) {
    const expression = job.strategy.matrix.environment;
    expect(expression).to.be.a('string');
    const match = expression.match(/^\$\{\{ fromJSON\(github\.event_name == '([^']+)' && '([^']+)' \|\| '([^']+)'\) \}\}$/);
    expect(match, 'bounded event-dependent matrix expression').not.to.equal(null);
    const [, manualEvent, manual, scheduled] = match;
    return JSON.parse(eventName === manualEvent ? manual : scheduled);
  }

  it('runs DEV only on manual dispatch', () => {
    expect(environments('workflow_dispatch')).to.deep.equal(['dev']);
  });

  it('retains the original approved runner after the ineffective comparison', () => {
    expect(job['runs-on']).to.equal('gh-hosted');
  });

  it('preserves both scheduled environments and the existing schedule', () => {
    expect(environments('schedule')).to.deep.equal(['prod', 'dev']);
    expect(workflow.on.schedule).to.deep.equal([{ cron: '0 14 * * *' }]);
  });

  it('reuses the released private-dependency setup with read-only permissions', () => {
    expect(workflow.permissions).to.deep.equal({ contents: 'read', actions: 'read' });
    const setup = job.steps.find((step) => step.name === 'Setup Node & NPM');
    expect(setup.uses).to.equal('Adobe-AEM-Sites/mysticat-ci/.github/actions/setup-node-npm@v3.5.1');
    expect(setup.env).to.deep.equal({
      MYSTICAT_RELEASE_BOT_APP_ID: actionExpression('secrets.MYSTICAT_RELEASE_BOT_APP_ID'),
      MYSTICAT_RELEASE_BOT_APP_PRIVATE_KEY: actionExpression('secrets.MYSTICAT_RELEASE_BOT_APP_PRIVATE_KEY'),
      MYSTICAT_DATA_SERVICE_REPO_READ_TOKEN: actionExpression('secrets.MYSTICAT_DATA_SERVICE_REPO_READ_TOKEN'),
    });
    expect(job.steps.some((step) => step.run?.includes('git config'))).to.equal(false);
    expect(job.steps.some((step) => step.run === 'npm ci')).to.equal(false);
  });

  it('scopes import credentials and rejects pending coverage on manual runs', () => {
    const tests = job.steps.find((step) => step.name === 'Run tests');
    expect(tests.env.AEM_E2E_IMPORT_API_KEY_PROD)
      .to.equal(actionExpression("matrix.environment == 'prod' && secrets.AEM_E2E_IMPORT_API_KEY_PROD || ''"));
    expect(tests.env.AEM_E2E_IMPORT_API_KEY_DEV)
      .to.equal(actionExpression("matrix.environment == 'dev' && secrets.AEM_E2E_IMPORT_API_KEY_DEV || ''"));
    expect(tests.uses).to.match(/^Adobe-AEM-Sites\/mysticat-ci\/\.github\/actions\/test-metrics@[a-f0-9]{40}$/);
    expect(tests.run).to.equal(undefined);
    expect(tests.with['command-json']).to.equal(actionExpression(
      'github.event_name == \'workflow_dispatch\' && \'["npm","run","test-e2e","--","--forbid-pending"]\' || \'["npm","run","test-e2e"]\'',
    ));
  });

  it('verifies deployed revision before mutations and stability even after test failure', () => {
    const before = job.steps.findIndex((step) => step.id === 'dev-revision');
    const tests = job.steps.findIndex((step) => step.name === 'Run tests');
    expect(before).to.be.lessThan(tests);
    expect(job.steps[before].if).to.equal("github.event_name == 'workflow_dispatch'");
    expect(job.steps[before].run).to.equal('node scripts/verify-dev-e2e.mjs before');
    const after = job.steps[tests + 1];
    expect(after.if).to.equal(
      "always() && github.event_name == 'workflow_dispatch' && steps.dev-revision.outcome == 'success'",
    );
    expect(after.run).to.equal('node scripts/verify-dev-e2e.mjs after');
  });
});
