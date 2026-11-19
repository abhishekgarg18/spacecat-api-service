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

// `profiles` is how many profiles a lane may have. The integration lane may carry two while the
// shards switch (docs/ci-test-metrics.md, "Sharded integration tests"): the profile of the runs
// before the switch and the provisional one of the runs after it, told apart by runner and
// fingerprint. Remove the obsolete one when the provisional numbers are finalised.
const LANES = [
  { suite: 'unit', environment: 'ci', profiles: 1 },
  { suite: 'it', environment: 'postgres', profiles: 2 },
];

describe('CI test metrics baseline', () => {
  let policy;
  let nvmrc;
  let ci;

  const profilesFor = ({ suite, environment, profiles }) => {
    const matches = policy.profiles
      .filter((p) => p.suite === suite && p.environment === environment);
    expect(matches.length, `${suite}/${environment} profiles`).to.be.within(1, profiles);
    const keys = new Set(matches.map((p) => `${p.runner_profile}/${p.configuration_sha256}`));
    expect(keys.size, `${suite}/${environment} profiles differ in runner or fingerprint`)
      .to.equal(matches.length);
    return matches;
  };
  const profileFor = (lane) => {
    const matches = profilesFor(lane);
    expect(matches, `exactly one ${lane.suite}/${lane.environment} profile`).to.have.lengthOf(1);
    return matches[0];
  };

  before(async () => {
    const [metrics, node, workflow] = await Promise.all([
      readFile(new URL('../../.github/test-metrics.json', import.meta.url), 'utf8'),
      readFile(new URL('../../.nvmrc', import.meta.url), 'utf8'),
      readFile(new URL('../../.github/workflows/ci.yaml', import.meta.url), 'utf8'),
    ]);
    policy = JSON.parse(metrics);
    nvmrc = node.trim();
    ci = yaml.load(workflow);
  });

  it('has the allowed number of profiles for every lane the shared workflow expects, and no others', () => {
    // The shared workflow expects the unit and the integration lane whenever it-postgres is on, and
    // enforce mode fails a lane that has no matching profile.
    expect(policy.schema_version).to.equal(1);
    expect(ci.jobs?.ci?.with, 'ci.yaml jobs.ci.with').to.be.an('object');
    const itMessage = 'it-postgres is off: drop the it/postgres profile and its LANES entry, '
      + 'the shared workflow stops expecting that lane';
    expect(ci.jobs.ci.with['it-postgres'], itMessage).to.equal(true);
    const total = LANES.reduce((count, lane) => count + profilesFor(lane).length, 0);
    expect(policy.profiles).to.have.lengthOf(total);
  });

  it('binds every profile to the repository Node version and the unit profile to the CI runner', () => {
    // The reporter treats a different Node version as an incompatible baseline and, in enforce
    // mode, fails every run. Bump the profiles in a dedicated, reviewed change together with
    // .nvmrc.
    // Only these two bindings are checked here; architecture and the configuration fingerprint
    // are verified by the reporter itself.
    expect(nvmrc, '.nvmrc must pin an exact version').to.match(/^v?\d+\.\d+\.\d+$/);
    const exact = `v${nvmrc.replace(/^v/, '')}`;
    LANES.flatMap(profilesFor).forEach((profile) => {
      const label = `${profile.suite} (${profile.runner_profile})`;
      expect(profile.node_version, `${label} node_version`).to.equal(exact);
      expect(profile.platform, `${label} platform`).to.equal('linux');
      expect(profile.collector_version, `${label} collector_version`).to.equal('1');
      // Changes what peak PSS means; the reporter keys the profile on it.
      expect(profile.sample_interval_ms, `${label} sample_interval_ms`).to.equal(1000);
      expect(profile.configuration_sha256, `${label} configuration_sha256`)
        .to.match(/^[a-f0-9]{64}$/);
    });
    expect(profileFor(LANES[0]).runner_profile, 'unit runner_profile must equal ci.yaml build-runner')
      .to.equal(ci.jobs.ci.with['build-runner']);
    // The shared workflow's it-postgres-runner input defaults to gh-hosted.
    const itRunner = ci.jobs.ci.with['it-postgres-runner'] ?? 'gh-hosted';
    expect(profilesFor(LANES[1]).map((p) => p.runner_profile), 'an it/postgres profile for the '
      + 'ci.yaml it-postgres-runner').to.include(itRunner);
  });

  it('defines a fixed ceiling for runtime and peak memory in every lane', () => {
    LANES.flatMap(profilesFor).forEach((profile) => {
      const label = `${profile.suite} (${profile.runner_profile})`;
      ['duration_ms', 'peak_pss_bytes'].forEach((metric) => {
        const budget = profile.metrics?.[metric];
        expect(budget, `${label} ${metric}`).to.be.an('object');
        ['baseline', 'relative_tolerance', 'absolute_tolerance', 'maximum'].forEach((field) => {
          expect(budget[field], `${label} ${metric}.${field}`).to.be.a('number').that.is.at.least(0);
        });
        expect(budget.baseline, `${label} ${metric}.baseline`).to.be.above(0);
        expect(budget.relative_tolerance, `${label} ${metric}.relative_tolerance`).to.be.at.most(1);
        // Reporter formula (mysticat-ci docs/test-metrics.md, "Reviewed baselines and rollout", and
        // ratchet.mjs relativeLimit): a breach is observed > maximum, or observed >
        // baseline + max(absolute_tolerance, baseline * relative_tolerance).
        const ceiling = budget.baseline
          + Math.max(budget.absolute_tolerance, budget.baseline * budget.relative_tolerance);
        // Local policy (docs/ci-test-metrics.md): a noise floor, not a way to widen the ceiling.
        expect(budget.absolute_tolerance, `${label} ${metric}.absolute_tolerance is at most 10% of the baseline`)
          .to.be.at.most(budget.baseline * 0.1);
        // Headroom, so a maximum at the median cannot breach about half of ordinary runs.
        expect(budget.maximum, `${label} ${metric}.maximum needs at least 5% headroom`)
          .to.be.at.least(budget.baseline * 1.05);
        // A cap: widening a ceiling must be a deliberate edit of this test, not a quiet number
        // change.
        expect(budget.maximum, `${label} ${metric}.maximum is at most 35% above the baseline`)
          .to.be.at.most(budget.baseline * 1.35);
        expect(budget.maximum, `${label} ${metric}.maximum must not exceed the tolerance band`)
          .to.be.at.most(Math.round(ceiling));
      });
    });
  });
});
