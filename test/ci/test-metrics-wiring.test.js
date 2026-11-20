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

import { readFile } from 'node:fs/promises';
import { expect } from 'chai';
import yaml from 'js-yaml';

const actionExpression = (value) => `\${{ ${value} }}`;

describe('CI test measurement wiring', () => {
  let ci;
  let e2e;
  let baseline;

  before(async () => {
    const sources = await Promise.all([
      readFile(new URL('../../.github/workflows/ci.yaml', import.meta.url), 'utf8'),
      readFile(new URL('../../.github/workflows/e2e-tests.yaml', import.meta.url), 'utf8'),
      readFile(new URL('../../.github/test-metrics.json', import.meta.url), 'utf8'),
    ]);
    ci = yaml.load(sources[0]);
    e2e = yaml.load(sources[1]);
    baseline = JSON.parse(sources[2]);
  });

  it('opts into a pinned shared implementation and collect mode, without changing unit execution', () => {
    expect(ci.jobs.ci.uses).to.match(/mysticat-ci\/\.github\/workflows\/service-ci.yaml@[a-f0-9]{40}$/);
    expect(ci.jobs.ci.with['test-metrics']).to.equal(true);
    expect(ci.jobs.ci.with['test-metrics-mode'])
      .to.equal(actionExpression("vars.TEST_METRICS_MODE || 'collect'"));
    expect(baseline.schema_version).to.equal(1);
    expect(baseline.profiles).to.be.an('array');
    expect(ci.jobs.ci.steps).to.equal(undefined);
  });

  it('shards the PostgreSQL IT lane within the launcher limit, on the 4-core runner', async () => {
    const { MAX_SHARDS } = await import('../it/postgres/shards.mjs');
    const shards = ci.jobs.ci.with['it-postgres-shards'];
    expect(shards, 'it-postgres-shards').to.be.a('number').that.is.within(2, MAX_SHARDS);
    expect(Number.isInteger(shards)).to.equal(true);
    // Sharding pays off only with cores; the shared default runner is two-core gh-hosted.
    expect(ci.jobs.ci.with['it-postgres-runner']).to.equal('gh-hosted-linux-ubuntu24-4core');
  });

  it('pins all metrics entry points to the same reviewed shared-main merge commit', async () => {
    const ref = '87e267ba7c17ee425e340a9e7e8fa19dbf9f854c';
    const prefix = 'Adobe-AEM-Sites/mysticat-ci/.github/';
    const measurement = e2e.jobs['e2e-tests'].steps.find((step) => step.name === 'Run tests');
    const reporting = e2e.jobs['test-metrics'].steps.find((step) => step.with?.['results-directory']);
    expect(measurement, 'E2E "Run tests" step').to.be.an('object');
    expect(reporting, 'E2E report step with results-directory').to.be.an('object');
    expect(ci.jobs.ci.uses).to.equal(`${prefix}workflows/service-ci.yaml@${ref}`);
    expect(measurement.uses).to.equal(`${prefix}actions/test-metrics@${ref}`);
    expect(reporting.uses).to.equal(`${prefix}actions/test-metrics-report@${ref}`);
    // The docs name the pin; a re-pin must not leave them stale.
    const docs = await readFile(new URL('../../docs/ci-test-metrics.md', import.meta.url), 'utf8');
    expect(docs, 'docs/ci-test-metrics.md names the pinned commit').to.include(`\`${ref}\``);
    expect(docs, 'docs/ci-test-metrics.md links the pinned guide')
      .to.include(`mysticat-ci/blob/${ref}/docs/test-metrics.md`);
  });

  it('replaces rather than duplicates the E2E command, keeping manual and scheduled flags', () => {
    const { steps } = e2e.jobs['e2e-tests'];
    const measurements = steps.filter((step) => step.with?.suite === 'e2e');
    expect(measurements).to.have.lengthOf(1);
    const [measurement] = measurements;
    expect(measurement.uses).to.match(/mysticat-ci\/\.github\/actions\/test-metrics@[a-f0-9]{40}$/);
    expect(measurement.with['command-json']).to.equal(actionExpression(
      'github.event_name == \'workflow_dispatch\' && \'["npm","run","test-e2e","--","--forbid-pending"]\' || \'["npm","run","test-e2e"]\'',
    ));
    expect(measurement.with.environment).to.equal(actionExpression('matrix.environment'));
    expect(steps.some((step) => /npm run test-e2e/.test(step.run || ''))).to.equal(false);
  });

  it('preserves DEV-only manual execution and both deployment checks', () => {
    const job = e2e.jobs['e2e-tests'];
    expect(job.strategy.matrix.environment).to.equal(actionExpression(
      'fromJSON(github.event_name == \'workflow_dispatch\' && \'["dev"]\' || \'["prod", "dev"]\')',
    ));
    const before = job.steps.find((step) => step.id === 'dev-revision');
    const after = job.steps.find((step) => step.id === 'dev-stability');
    expect(before.run).to.equal('node scripts/verify-dev-e2e.mjs before');
    expect(before.if).to.equal("github.event_name == 'workflow_dispatch'");
    expect(after.run).to.equal('node scripts/verify-dev-e2e.mjs after');
    expect(after.if).to.equal("always() && github.event_name == 'workflow_dispatch' && steps.dev-revision.outcome == 'success'");
    expect(job.outputs['deployment-verified']).to.equal(actionExpression(
      "github.event_name == 'workflow_dispatch' && steps.dev-revision.outcome == 'success' && steps.dev-stability.outcome == 'success'",
    ));
    const measurement = job.steps.find((step) => step.with?.suite === 'e2e');
    expect(measurement.with['deployment-verified-at-start'])
      .to.equal(actionExpression("steps.dev-revision.outcome == 'success'"));
    expect(measurement.with['deployed-revision'])
      .to.equal(actionExpression("env.E2E_VERIFIED_DEV_VERSION || ''"));
  });

  it('reports the existing E2E artifacts separately and never launches tests in the reporting job', () => {
    const job = e2e.jobs['test-metrics'];
    expect(job).to.be.an('object');
    expect(job.needs).to.deep.equal(['e2e-tests']);
    expect(job.if).to.equal('always()');
    expect(job.steps.some((step) => step.uses === 'actions/download-artifact@v4')).to.equal(true);
    const report = job.steps.find((step) => step.with?.['results-directory']);
    expect(report.if).to.equal('always()');
    expect(report.with['expected-json']).to.equal(actionExpression(
      'github.event_name == \'workflow_dispatch\' && \'[{"suite":"e2e","environment":"dev"}]\' || \'[{"suite":"e2e","environment":"prod"},{"suite":"e2e","environment":"dev"}]\'',
    ));
    expect(report.with['upstream-result']).to.equal(actionExpression('needs.e2e-tests.result'));
    expect(report.with['e2e-deployment-verified'])
      .to.equal(actionExpression("needs.e2e-tests.outputs.deployment-verified == 'true'"));
    expect(job.steps.some((step) => /(?:npm|mocha)/.test(step.run || ''))).to.equal(false);
  });

  it('restricts non-collect E2E reporting and strict artifact-download failures to dispatch', () => {
    const { steps } = e2e.jobs['test-metrics'];
    const report = steps.find((step) => step.with?.['results-directory']);
    const download = steps.find((step) => step.uses === 'actions/download-artifact@v4');
    expect(report.with.mode).to.equal(actionExpression(
      "github.event_name == 'workflow_dispatch' && vars.E2E_TEST_METRICS_MODE || 'collect'",
    ));
    expect(download['continue-on-error']).to.equal(actionExpression(
      "github.event_name != 'workflow_dispatch' || vars.E2E_TEST_METRICS_MODE != 'enforce'",
    ));
  });
});
