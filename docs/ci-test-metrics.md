# CI test runtime and memory

Each existing suite runs **once**. Shared `mysticat-ci` actions record wall time
and sampled process-tree PSS/RSS during that same execution. The reporting job
only reads artifacts and compares reviewed baselines; it never runs tests again.
There are no automatic confirmation reruns or baseline updates.

## Existing lanes stay separate

| Lane | Execution | Measurement boundary |
| --- | --- | --- |
| Unit | Existing shared build job | Existing npm test command, including coverage and shutdown |
| PostgreSQL IT | Existing parallel integration job | Existing Mocha command, including setup/teardown inside the harness |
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

## Collect, then agree baselines

Reporting is enabled, initially in **collect** mode:

- `TEST_METRICS_MODE` controls unit/IT comparisons.
- `E2E_TEST_METRICS_MODE` controls comparisons for manual, deployment-verified DEV
  runs separately. Scheduled PROD/DEV runs always use `collect`, even when this
  variable is `warn`, `enforce` or invalid, because the schedule does not verify
  deployment identity. Missing scheduled artifacts remain advisory.
- Unset variables default to `collect`; supported modes are `collect`, `warn`,
  and `enforce`. Invalid values fail configuration validation.

`.github/test-metrics.json` deliberately starts with no profiles. Gather ordinary
successful comparable runs first; do not invent duration or PSS limits. Add
approved profiles through a reviewed change, using their exact runner, Node,
architecture, sampling, command/config fingerprint and suite/environment.
The reporter fetches policy JSON from the committed default branch, not from
the PR checkout. A PR cannot relax its own comparison by editing a local profile.

`warn` reports breaches/incomplete data without a performance failure. `enforce`
fails for absolute runtime/PSS budget violations, increases beyond agreed noise
tolerances, missing/incompatible baselines or incomplete/failed measurements.
Skipped/deduplicated tests never become zero-second passes; the existing dedup
decision still chooses the one heavy execution. The latest job attempt wins,
including failure, rather than cherry-picking an older successful result.

## Activation and trust

This pilot uses the same immutable, main-reachable merge commit
`b9fd2e20757120c1e45fee9784eca921f2660df1` for the shared service workflow,
E2E measurement action and E2E report action. It contains
[mysticat-ci PR #11](https://github.com/Adobe-AEM-Sites/mysticat-ci/pull/11),
[artifact isolation #12](https://github.com/Adobe-AEM-Sites/mysticat-ci/pull/12),
[tolerance for a few unreadable PSS samples #15](https://github.com/Adobe-AEM-Sites/mysticat-ci/pull/15)
and [#16](https://github.com/Adobe-AEM-Sites/mysticat-ci/pull/16), which moves the
workflow's own internal action pins onto `main` so the unit and integration lanes run
the same collector as the E2E lane (inside the pinned workflow those internal refs are
`4a85788`, the merge of #15, which has the same code). Moving to a published release requires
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

See the [pinned shared action guide](https://github.com/Adobe-AEM-Sites/mysticat-ci/blob/b9fd2e20757120c1e45fee9784eca921f2660df1/docs/test-metrics.md)
for the baseline schema, comparison formula, quality checks and limitations.
