# CI test runtime and memory

Each existing suite runs **once**. Shared `mysticat-ci` actions record wall time
and sampled process-tree PSS/RSS during that same execution. The reporting job
only reads artifacts and compares reviewed baselines; it never runs tests again.
There are no automatic confirmation reruns or baseline updates.

## Existing lanes stay separate

| Lane | Execution | Measurement boundary |
| --- | --- | --- |
| Unit | Existing shared build job | Existing npm test command, including coverage and shutdown |
| PostgreSQL IT | Existing parallel integration job, as three isolated shards on the 4-core runner | The shard launcher running the existing Mocha command per shard, including each shard's setup/teardown; see "Sharded integration tests" |
| E2E DEV/PROD | Existing scheduled workflow; manual dispatch stays DEV-only | Existing E2E command, separated by environment |

Dependency installation/authentication outside the command are not timed. No
workers, heap limits, timeouts, coverage thresholds, exclusions, schedules,
credentials or test selection are changed. Release dependency changes are described
below; test-command measurement does not cover the whole delivery path. Post-deployment
tests are a separate lane, not silently counted as E2E.

Linux PSS apportions shared pages; RSS is a reference that double-counts them.
The sampled peak is the simultaneous sum of the **command process tree**,
including workers—not the sum of historical individual peaks. It excludes the
observer, remote services, and Docker-daemon-managed database/vendor containers.
Do not call IT process-tree memory total Docker/runner memory. Scans are not
atomic and short peaks can be missed; quality, gaps, raw samples and observer
CPU overhead are retained. This is not a retained JS-heap measurement.

Find `test-metrics-*` artifacts and the job summaries in the relevant workflow
run. Unit/IT share their CI run; E2E has its own workflow run and environment.
Never attach yesterday's production E2E measurements to today's PR. Manual DEV
retains before/after deployment checks. Scheduled/unverified E2E is useful data
but is not eligible as verified PR-deployment ratchet evidence.

## Sharded integration tests

The PostgreSQL integration lane runs as **three isolated shards in the one `ci / it-postgres`
job on the 4-core runner** (`it-postgres-shards: 3`, `it-postgres-runner:
gh-hosted-linux-ubuntu24-4core` in `ci.yaml`; mysticat-ci's `it-postgres-shards` input). The
suite is CPU-bound: on the 2-core default runner two shards were barely faster than one, while
three shards on four cores cut the measured command from about 440 s to about 238 s.

- **What runs.** The shared workflow runs `node test/it/postgres/shards.mjs --shards 3 --spec
  'test/it/postgres/**/*.test.js' -- npx mocha --require test/it/postgres/harness.js --timeout
  30000`. The launcher runs that Mocha command once per shard with the shard's files; the test
  inventory is unchanged. It refuses more shards than matching spec files.
- **Isolation.** Shard *i* uses the Compose project `spacecat-it-s<i>` and every IT host port
  (`PORT_DEFAULTS` in the launcher) moved by `i * 100`, so each shard has its own database,
  PostgREST, S3, vendor mocks and dev server, and no shard uses the default stack's ports.
- **Balancing.** Files are spread longest-first by `test/it/postgres/shard-weights.json`
  (per-file wall time including hooks, measured in CI). Each run prints fresh numbers in the
  "Per-file wall times" log group; copy them into that file when the shard times in the job
  summary drift apart.
- **One shard locally.** `--select <i>` runs only shard *i* with live output and the same
  project and ports as in CI; see `test/it/README.md`.
- **Interrupts.** On cancellation or the job timeout the launcher prints the last 40 log lines
  of each running shard, forwards the signal to every shard and removes the shards' Compose
  projects.
- **Measurement.** Still one `it/postgres` record per run. Wall time is the whole sharded run
  (the slowest shard, with its own image pull, start-up and teardown); peak PSS is the
  simultaneous sum of the three shards' Mocha process trees, still without the containers
  (now three sets).
- **Baseline.** The launcher command (with the shard count) is part of the fingerprint and
  the runner is part of the profile key, so the single-process profile above does not match
  sharded runs. The matching provisional profile is added by
  [#540](https://github.com/Adobe-AEM-Sites/spacecat-api-service/pull/540), which owns that
  change to `.github/test-metrics.json` and must be merged first; this change does not edit
  the policy. Until then `ci / tests-performance-regression-check` reports the
  integration lane as unbaselined. Changing the shard count or runner later needs a new
  profile the same way.

## Collect, then agree baselines

Reporting is enabled, initially in **collect** mode:

- `TEST_METRICS_MODE` controls unit/IT comparisons.
- `E2E_TEST_METRICS_MODE` controls comparisons for manual, deployment-verified DEV
  runs separately. Scheduled PROD/DEV runs always use `collect`, even when this
  variable is `warn`, `enforce` or invalid, because the schedule does not verify
  deployment identity. Missing scheduled artifacts remain advisory.
- Unset variables default to `collect`; supported modes are `collect`, `warn`,
  and `enforce`. Invalid values fail configuration validation.

`.github/test-metrics.json` holds two reviewed profiles, one for each lane the
shared workflow expects: the unit lane (`unit` / `ci`) and the PostgreSQL
integration lane (`it` / `postgres`). In `enforce` mode a lane without a matching
profile fails, so both are required. While the integration lane switches to shards it
also has a provisional second profile (see "Sharded integration tests" below); the table
here is the single-process one. The profiles are a **fixed ceiling**, not a
ratchet: a faster run always passes, and neither a run nor a PR ever moves the
numbers. They change only in a dedicated, reviewed change.

| Lane | Metric | Baseline (median) | Tolerance (relative / absolute) | Ceiling | Hard `maximum` |
| --- | --- | --- | --- | --- | --- |
| unit | Runtime | 190 s | 27% / 5 s | 241.3 s | 241 s |
| unit | Peak process-tree PSS | 10.20 GB (9.50 GiB) | 15% / 200 MB | 11.73 GB (10.9 GiB) | 11.64 GB (10.8 GiB) |
| integration | Runtime | 1032 s | 24% / 10 s | 1279.7 s | 1275 s |
| integration | Peak process-tree PSS | 1.50 GB (1.40 GiB) | 17% / 50 MB | 1.76 GB (1.63 GiB) | 1.75 GB (1.63 GiB) |

The ceiling column is the formula value. The tolerance is derived from `maximum` (rounded up to a whole percent), so the hard `maximum` is the limit that actually applies in every row.

A breach is `observed > maximum`, or `observed > baseline + max(absolute, baseline x
relative)`; see the [pinned shared guide](https://github.com/Adobe-AEM-Sites/mysticat-ci/blob/87e267ba7c17ee425e340a9e7e8fa19dbf9f854c/docs/test-metrics.md#reviewed-baselines-and-rollout).
The integration lane's memory is the Mocha process tree only; the Docker-managed
database and vendor containers are not included. Each profile's `runner_profile`
comes from that lane's own result artifact. For the integration lane that is the
`it-postgres-runner` set in `ci.yaml`: `gh-hosted` for the single-process runs the table
above describes, `gh-hosted-linux-ubuntu24-4core` since the lane runs as shards (see
"Sharded integration tests"). Watch for an incompatible-baseline annotation on it.

### How the numbers were derived (and how to re-baseline)

The baselines are the medians of the 25 successful `main` push runs of `ci.yaml`
from run `40863016294` to `41616804704` (2026-10-29 to 2026-11-03, same runner, Node
and configuration fingerprint in both lanes). From each run's `test-metrics-unit-ci-1`
and `test-metrics-it-postgres-1` artifact (`*.result.json`) take `duration_ms` and
`memory.sampled_peak_pss_bytes` (a run whose only memory flaw is the end-of-run PSS gap
fixed in mysticat-ci#15 counts as complete). Round the median runtime to the second and
memory to 10 MB. The hard `maximum` is the **worst run of the window plus 10%**, rounded
up to the second or 10 MB, and the relative tolerance is the smallest whole percent that
puts the formula ceiling at or above it.

| Lane | Metric | Worst run in the window | `maximum` |
| --- | --- | --- | --- |
| unit | Runtime | 218,865 ms | 241,000 ms |
| unit | Peak PSS | 10,574,301,184 B | 11,640,000,000 B |
| integration | Runtime | 1,158,405 ms | 1,275,000 ms |
| integration | Peak PSS | 1,586,883,584 B | 1,750,000,000 B |

That leaves about 27% (unit runtime), 14% (unit memory), 24% (integration runtime) and
17% (integration memory) above the baselines. Against the six newest runs of the window,
whose medians are higher than the whole-window ones, the room is smaller: about 26%, 14%,
**16%** and 15%, so the integration runtime is the first limit to watch. A regression smaller than that passes;
that is the accepted blind spot of a fixed gate, and it is the price of not blocking
honest PRs on runner noise. The first calibration used 19 runs and sat only 8-10% above
its worst run; a later run then took 219 s against a 213.9 s ceiling, which is why the
window was widened. The suites also grow with the code (the integration median rose
from about 1008 s to about 1096 s within a day), so expect a dedicated re-baseline
after large test additions. Re-baseline the same way, only from runs with the same
Node, runner and fingerprint, and keep this table and run range in step with the file.

Re-baseline when either of these holds, checked from the `test-metrics-*` artifacts of the
last 10 successful `main` runs: the median of a metric reaches 90% of its `maximum`, or two
ordinary runs breach it within a week. The people who watch this and approve a change are
the owners decided in [#341](https://github.com/Adobe-AEM-Sites/spacecat-api-service/issues/341).

### Sharded integration tests: provisional profile

The integration lane is moving to three isolated shards on the 4-core runner
(`it-postgres-shards: 3`, `it-postgres-runner: gh-hosted-linux-ubuntu24-4core`, mysticat-ci
[#25](https://github.com/Adobe-AEM-Sites/mysticat-ci/pull/25)). That changes the measured command, so
the fingerprint, and the runner, so the profile key. To keep `enforce` on during the switch, the
policy carries a second, provisional `it` / `postgres` profile **before** the switch lands
("make before break"): until then every run still matches the profile above, and from the switch on
every run matches this one.

| Metric | Baseline (median) | Tolerance (relative / absolute) | Hard `maximum` |
| --- | --- | --- | --- |
| Runtime | 238 s | 28% / 10 s | 304 s |
| Peak process-tree PSS (3 shards together) | 3.73 GB | 21% / 50 MB | 4.50 GB |

It binds runner `gh-hosted-linux-ubuntu24-4core` and fingerprint `ea1d94cb…4200` (the launcher
command with `--shards 3`; computed with mysticat-ci `core.mjs` against this repository and equal to
the CI artifacts). The numbers come from the five 3-shard prototype runs `44061902726`,
`44063152788`, `44063288302`, `44064728838` and `44064764201` (17 Nov 2026, draft
[#539](https://github.com/Adobe-AEM-Sites/spacecat-api-service/pull/539)): runtime 236.1-243.1 s,
PSS 3.63-3.75 GB, all with complete memory. With only five same-day samples from prototype
branches, the `maximum` is the worst run plus 25% (runtime) and 20% (memory), wider than the
usual 10%. Wall time is the whole sharded run (slowest shard, including its own image pull,
container start and teardown); PSS is the simultaneous sum of the three shards' Mocha process
trees, and still excludes the three sets of containers.

Order of changes, all reviewed PRs, no repository-variable change:

1. This profile (and the baseline test that allows two integration profiles) lands on `main`.
2. The switch lands: launcher, shard settings and the mysticat-ci re-pin.
3. After at least 10 successful `main` runs on shards, a dedicated PR replaces these numbers as in
   the previous section and removes the single-process `gh-hosted` profile; the baseline test then
   allows one integration profile again.

If the switch is reverted, the single-process profile is still there; remove the provisional one in
the same way. `TEST_METRICS_MODE=warn` (below) remains the break-glass if anything does not match.

### What makes a baseline incompatible

A profile is bound to the suite, runner, **exact** Node version, collector version
and the test-configuration fingerprint (test command, the `test` script and
Mocha/c8/nyc settings in `package.json`, and Mocha/nyc config files; not
dependencies). The shared Node setup reads `.nvmrc`, which pins an exact version.
Changing any of these makes the baseline incompatible, and `enforce` then fails
closed. Re-pinning the shared `mysticat-ci` refs can change the collector version, the
fingerprint or a runner label, so treat a re-pin as a re-baseline trigger and check the
warn-mode annotations on its PR. A unit test in this repo pins the Node version to `.nvmrc`, the unit runner to `ci.yaml`,
the platform, collector version, sampling interval and fingerprint format, the profile
set, and sane ceilings (including a noise-floor cap of 10% of the baseline on
`absolute_tolerance` and at least 5% headroom for `maximum`). The architecture, the
actual fingerprint value and the integration runner label are verified by the reporter.

Because the reporter reads the policy from the default branch, a PR that changes
one of them cannot pass `enforce` even when it updates the profile in the same PR.
Procedure for a deliberate Node, runner or test-configuration change:

1. A repository owner temporarily sets `TEST_METRICS_MODE=warn` (breaches and
   incompatibilities are annotated, nothing fails).
2. Merge the change together with provisional profiles taken from the change PR's own
   `test-metrics-*` artifacts (the unit and integration runs on the new Node, runner or
   configuration, never an edited version string), with generous tolerances: that is a
   single sample per lane. Profiles are matched by their compatibility fields: add the
   new profiles and remove the obsolete ones.
3. After at least 10 successful `main` runs on the new configuration, a dedicated PR
   replaces them with final numbers derived as in the previous section.
4. Set `TEST_METRICS_MODE=enforce` again.

The same switch is the break-glass if `main` itself breaches a ceiling and blocks
release or deployment: fix or re-baseline in a dedicated change, restore `enforce`,
and re-run the failed `main` run so release and deployment can proceed. Who owns the
profiles and may flip the variable is tracked in
[#341](https://github.com/Adobe-AEM-Sites/spacecat-api-service/issues/341).

The E2E lane has no profile and is never gated; scheduled runs always use `collect`.
The reporter fetches policy JSON from the committed default branch, not from the
PR checkout. A PR cannot relax its own comparison by editing a local profile. It can
still edit the workflow, including the mode input, so the gate is only as strong as the
trusted-workflow and CODEOWNERS prerequisite described below and in
[#341](https://github.com/Adobe-AEM-Sites/spacecat-api-service/issues/341).

`warn` reports breaches/incomplete data without a performance failure. `enforce`
fails for absolute runtime/PSS budget violations, increases beyond agreed noise
tolerances, missing/incompatible baselines or incomplete/failed measurements.
Skipped/deduplicated tests never become zero-second passes; the existing dedup
decision still chooses the one heavy execution. The latest job attempt wins,
including failure, rather than cherry-picking an older successful result.

## Activation and trust

This pilot uses the same immutable, main-reachable commit
`87e267ba7c17ee425e340a9e7e8fa19dbf9f854c` for the shared service workflow,
E2E measurement action and E2E report action: the merge of
[mysticat-ci #24](https://github.com/Adobe-AEM-Sites/mysticat-ci/pull/24), right after
[#25](https://github.com/Adobe-AEM-Sites/mysticat-ci/pull/25) (sharded integration tests).
Since the previous pin `b52d427` it adds the check name
`tests-performance-regression-check` (#19), the opt-in comment, timing and memory-hint inputs
(#21-#23, left off here), #25, and #24, which moves the workflow's internal metrics action
pins from `4a85788` to `2c69a77`; the collector, fingerprint and comparison code is the same
at both. It also contains
[mysticat-ci PR #11](https://github.com/Adobe-AEM-Sites/mysticat-ci/pull/11),
[artifact isolation #12](https://github.com/Adobe-AEM-Sites/mysticat-ci/pull/12),
[tolerance for a few unreadable PSS samples #15](https://github.com/Adobe-AEM-Sites/mysticat-ci/pull/15)
and [#16](https://github.com/Adobe-AEM-Sites/mysticat-ci/pull/16), which moves the
workflow's own internal action pins onto `main` so the unit and integration lanes run
the same collector as the E2E lane (#24 has since moved those internal refs to `2c69a77`,
which has the same collector code). It also contains
[#17](https://github.com/Adobe-AEM-Sites/mysticat-ci/pull/17), the feature-branch DEV
deploy fix (SITES-56317), and [#18](https://github.com/Adobe-AEM-Sites/mysticat-ci/pull/18),
which lets that job post its PR status comment (SITES-56331). Neither changes the metrics
actions or their guide.
Moving to a published release requires
an explicit version change. No tag or release is published by this PR.

After baseline/noise-policy review, move through warn to enforce. Maintainers
must then configure trusted required checks/workflows and policy ownership and
demonstrate that breaches and missing results actually block merging. Editable
caller workflows or a job name alone are not anti-bypass protection; the code
does not modify rulesets, approvals or repository variables automatically.
The shared workflow includes the `test-metrics` reporting job in the dependencies
of semantic release and stage/branch deployment. The worker deployment also depends
on the reusable CI result. **Any failure of that reporting job can therefore stop
release/deployment, including in collect mode**: setup failures, job timeouts or invalid
mode values are not performance-budget warnings. A schema-invalid or unavailable
baseline and missing measurement artifacts are advisory in collect/warn mode, but
fail closed in enforce mode. Setting enforce while `profiles` is empty also fails.

Treat `TEST_METRICS_MODE` and `E2E_TEST_METRICS_MODE` as release/workflow-affecting
configuration, not display preferences. Change them only through an owner-reviewed
rollout after valid baseline profiles are on the default branch. The scheduled E2E
report remains collect-only; this does not suppress actual E2E test failures or make
setup/reporting infrastructure failures successful.

Measurements and policy are not tamper-proof attestations: tests and collectors run
under the same job identity, so PR-controlled code could modify a result before upload.
Protected workflow/policy ownership and trusted required checks are prerequisites
before claiming anti-bypass protection.

See the [pinned shared action guide](https://github.com/Adobe-AEM-Sites/mysticat-ci/blob/87e267ba7c17ee425e340a9e7e8fa19dbf9f854c/docs/test-metrics.md)
for the baseline schema, comparison formula, quality checks and limitations.
