# Testing and mocking

Read this guide before adding or changing tests. The [shared agent policy](../CLAUDE.md#testing-patterns)
is the short checklist; this guide explains the choices and exceptions. Existing
neighboring tests and historical plans may contain legacy patterns, so do not
copy them without checking the current policy.

## Choose the narrowest boundary

1. **Use real code for pure logic.** A DTO or calculation usually needs inputs and
   assertions, not a mocked module graph. Do not stub the behavior under test.
2. **Use existing dependency injection.** Supply fresh context/data-access fakes
   when the controller already accepts them; do not replace modules to reach an
   injectable boundary.
3. **Stub a client or factory method when that isolates the side effect.** A
   sandbox-owned SDK factory stub can keep the real token/request helper under
   test without reimporting its controller graph. Assert the factory call, error
   path, and relevant bypass/non-call cases.
4. **Use esmock when an ESM import must be replaced.** Load the mocked module once
   per owning suite. Prefer direct dependency replacements; esmock's second
   argument covers direct imports, not every transitive consumer. Its third
   argument replaces dependencies across the import tree and should be used only
   when that broader scope is necessary and understood.

For a real non-esmock example, see the `auto-fix suggestions for CS` describe
block in [suggestions.test.js](../test/controllers/suggestions.test.js).
It replaces `ImsPromiseClient.createFrom` while the real token helper remains
under test, and assertions verify the factory call. That legacy file creates its
sandbox at `describe` scope; copy only the narrow factory-stub technique, not
that sandbox lifetime. New tests should use the per-test sandbox pattern below.
Prefer this seam when available; the module-replacement example teaches the
fallback for dependencies that require ESM replacement.

Always prove interception at the boundary the code actually uses. An interceptor
or mock declaration alone is not evidence that a request used it. Assert the
expected client call/arguments or consumed HTTP interceptor as well as the
observable result. Fix missed interception, never widen the unit network allowlist
to make a test pass.

## Share module wiring, not test state

| Resource | Default owner and lifetime |
| --- | --- |
| Expensive mocked ESM graph and plain forwarding functions | Load once in the owning suite's `before` |
| Unit-test Sinon fakes, behavior, and mutable fixtures/context | Recreate in `beforeEach` using a per-test sandbox |
| Controller instance that captures request context | Construct from the imported factory after the test's context/fake overrides |
| Patched methods, fake clocks, globals, environment, async resources | Restore or close explicitly in the owning suite's teardown |
| Integration database/vendor state | Reset through the owning harness/suite boundary, not indiscriminately before every test |

A stable forwarding function such as `(...args) => clientStub(...args)` reads the
current test's variable when called. Passing `clientStub` itself while loading the
module captures the value at import time, before fresh test setup, and does not
follow later reassignment.

Use the [executable lifecycle example](../test/examples/mocking-lifecycle.test.js)
and its [controller](../test/fixtures/mocking-example/controller.js) and
[client](../test/fixtures/mocking-example/client.js) fixtures as the small,
linted template. The example imports the default factory once, constructs an
instance after each test's overrides, checks an overridden result followed by
fresh defaults, and asserts rejection propagation and client calls. The fixture
captures context at construction, like production factories: overriding a field
after construction would be too late. Keep the override/default cases in order
and run the whole file to demonstrate the cross-test reset; running the default
case alone only verifies its own behavior. The fixture client has no network or
external I/O and throws if it is not replaced. Production code remains under `src/`.

Do not create Sinon fakes at module or `describe` scope for new tests. A fake on
Sinon's default sandbox can outlive its registration when another spec calls
`sinon.restore()`, so later `sinon.reset()` may no longer clear it. A `describe`
callback runs during collection, not before each test. Fresh sandbox-owned fakes
avoid that lifetime mismatch. `resetHistory()` clears calls, `resetBehavior()`
clears behavior, `reset()` does both, and `restore()` restores sandbox-owned
patches; these operations are not interchangeable.

Mocha reuses worker processes for multiple files. Parallel execution does not
provide a fresh module cache or globals for each spec. Restore owned fake timers,
fetch patches, and environment mutations; await outstanding asynchronous work and
close owned clients/servers. The root harness's global cleanup is a safety net,
not permission to leak state. Changing mock lifetimes warrants a serial run with
neighboring files, not just a passing isolated file.

## Enforcement and fresh-module exceptions

The existing [ESLint configuration](../eslint.config.js) rejects module-scope
Sinon fake factories, including bare imported factory names. Its syntactic check
does not cover every `describe`-body or helper-created fake. Those gaps do not make
shared test state the recommended pattern.

The [no-esmock-in-before-each rule](../test/eslint-rules/no-esmock-in-before-each.js)
follows statically resolvable hook-level reloads. Consult the rule and its tests
for supported syntax rather than duplicating its detection list here. Cross-file
wrappers and runtime-computed calls remain review concerns: moving a reload into
a helper does not remove its per-test cost.

The [inventory and fresh-state allowlist](../test/eslint-rules/esmock-before-each-baseline.js)
have different purposes:

- `ESMOCK_BEFORE_EACH_LEGACY_BASELINE` records exact file/module/count debt that
  should shrink. Do not add entries or increase counts to get a feature PR green.
- `ESMOCK_FRESH_MODULE_ALLOWLIST` is for a genuinely necessary fresh-module-state
  test, with a specific reason and exact count subject to explicit review. Prefer
  a private import inside the relevant test or a narrow owning suite over a root
  reload for unrelated cases. Examples include a module-scoped cache, an
  import-time environment value, or a warn-once latch that is itself under test.
- Central integrity tests catch missing/renamed files, stale entries, duplicates,
  and count mismatches. Do not bypass or regenerate away those failures.

The [ESLint configuration](../eslint.config.js) is the source of truth for normal
and strict rule severity; [issue #76](https://github.com/Adobe-AEM-Sites/spacecat-api-service/issues/76)
tracks the rollout. The prospective-merge `merge-lint` job and
[mandatory agent pre-commit checks](../CLAUDE.md#mandatory-pre-commit-checks-for-coding-agents)
use `ESMOCK_GUARD_STRICT=true`. A local warning is not approval to add a reload.
Do not change the rule severity, inventory, or merge checks as a shortcut.

## Running and debugging tests

Run these commands from the repository root. [package.json](../package.json) is
the source of truth for runner flags.

| Command | Scope and purpose |
| --- | --- |
| `npm test` | Full unit suite and c8 coverage, four parallel workers, 3072 MiB per-process heap ceiling |
| `npm run test:files -- test/examples/mocking-lifecycle.test.js` | Explicit unit files, same guard/timeout/exclusions, no full-suite coverage gate |
| `npm run test:serial -- --forbid-only` | Full unit suite and coverage in one process, 8192 MiB heap; reject exclusive tests explicitly in serial mode |

All three retain `test/unit-network-guard.js`, the 10-second timeout, and the
IT/Post-Deploy exclusions. The guard blocks real external hosts and reapplies the
loopback-only policy before each test. `test/setup-env.js` supplies the shared
assertion plugins, transport setup, and root cleanup hooks. A raw Mocha command
is not an equivalent unit runner.

- Always pass explicit `.test.js` paths to `test:files`. An empty list can fall
  back to Mocha's default recursive discovery rather than do nothing. This command
  is not an automatic diff selector.
- Do not append `-g`/`--grep` or `--invert`/`--no-invert` overrides. The scripts'
  `-i -g 'Post-Deploy'` excludes deployed tests; replacing either changes that
  filter. Select files instead. `-i` means invert, not parallel mode.
- File-level selection is the smallest supported unit-selection workflow in this
  guide. Do not commit `it.only` or `describe.only`. Parallel Mocha rejects them,
  but current lint and default serial mode do not. The serial recipes below add
  `--forbid-only` explicitly rather than silently running an exclusive subset.
- Selected-file success is fast feedback, not full coverage validation. Before
  committing, run all [mandatory checks](../CLAUDE.md#mandatory-pre-commit-checks-for-coding-agents).

For a small serial neighbor run, retain the guarded runner and its exclusions:

```bash
npm run test:files -- --no-parallel --forbid-only test/examples/mocking-lifecycle.test.js test/setup-env.test.js
```

Use the debugger only on a trusted local machine without production credentials
exported or loaded. Loopback binding prevents remote exposure, but another local
process can still attach and inspect memory or execute code; do not use this
recipe on shared hosts.

To attach a debugger to one unit file, disable the worker pool and bind the
inspector only to loopback. The address-bearing `--node-option inspect-brk=...`
does not automatically disable the current Mocha version's 10-second timeout.
For interactive debugging only, pass `--timeout 0` so an in-test breakpoint can
remain paused longer than ten seconds. This does not change normal unit or CI
limits. Attach on port 9229, then resume execution:

```bash
npm run test:files -- --no-parallel --forbid-only --timeout 0 --node-option inspect-brk=127.0.0.1:9229 test/examples/mocking-lifecycle.test.js
```

For a non-pausing smoke run, replace the inspector option with
`inspect=127.0.0.1:0` and omit `--timeout 0`, retaining the normal timeout and
using an ephemeral inspector port. Do not replace these recipes with raw Mocha
or a process-wide inspector option that also affects npm and parallel workers.

## Integration and deployed tests

Integration tests exercise the real API, middleware, controllers, DTOs, access
control, and PostgreSQL/PostgREST. External vendors may be substituted using
stateful local mock services or targeted transport stubs. This is not the same as
mocking out the API implementation, and is not live-vendor acceptance testing.

Follow [test/it/README.md](../test/it/README.md) for seed ownership, mock versions,
state reset, container setup, and timeout requirements. Use the harness's owning
`describe` reset boundary; do not move `resetData()` into `beforeEach` and repeat
expensive reseeding for every case without a demonstrated need. Reset stateful
vendor mocks through their harness controls. Keep test-only credentials and
transport/auth exceptions confined to that harness.

`resetPostgres()` does not reset Semrush vendor mocks. A case that creates vendor
projects must restore those mocks in teardown, including on failure, so later
files see the harness seed rather than the previous case's published projects.

### Selecting local endpoints

The IT stack's host ports use `IT_SERVER_PORT`, `IT_POSTGRES_PORT`,
`IT_POSTGREST_PORT`, `IT_POSTGREST_ADMIN_PORT`, `IT_MINIO_PORT`,
`IT_PE_MOCK_PORT` and `IT_UM_MOCK_PORT`. Set them before starting the harness.
Check listeners with `lsof -nP -iTCP -sTCP:LISTEN`; do not stop another session's
server to reclaim a default port. Concurrent Compose stacks also need distinct
project/container names and loopback port bindings.

The workspace `local-validate` runner uses a separate authenticated local stack.
Its `--base-url`, `--data-service-url` and `--api-checkout` flags override workspace
defaults; forward the actual endpoints when starting services on other ports.
Reuse an existing API only after matching its listener's working directory to the
intended checkout and confirming its data-service endpoint. Reachability alone is
not source provenance. The synthetic IT stack is not authenticated live-vendor
validation.

The deployed E2E and post-deploy scripts intentionally exercise real configured
services and do not use the unit network guard. Do not run them as substitutes
for isolated unit tests or describe mock-backed IT as proof of deployed behavior.

## Troubleshooting

- **Passes alone, fails with neighbors:** check shared fakes/context, captured old
  stubs, module state, leaked globals/timers, and incomplete async cleanup. Run a
  guarded serial neighbor selection before assuming parallel mode is the cause.
- **Unexpected network block:** inspect the actual consumer and transport. A
  direct esmock replacement does not intercept a dependency imported deeper in
  the graph. Verify the injected call instead of enabling external networking.
- **Slow suite:** distinguish imports, hooks/fixture setup, test bodies, coverage
  aggregation, and teardown. Test-body timings omit expensive hook work. Reduce
  repeated graph loading or fixture resets rather than only raising timeouts.
- **Out of memory:** isolate the file with `test:files` and inspect retained
  graphs/fixtures. Worker count and per-process heap are a pair, not an aggregate
  memory measurement. An esmock dependency upgrade does not eliminate retention.
- **Hang or incomplete coverage:** restore owned resources and keep the harness's
  `v8.takeCoverage()` root `afterAll` hook. It flushes per file in parallel and
  once for the serial suite. Do not add forced exit or remove coverage checks to
  hide the problem. Test a harness hook through its narrow mutable boundary rather
  than reimporting the whole environment setup and rerunning its side effects.

The existing `test:serial` script's `--exit` is the reviewed serial-mode exception;
do not copy it into the naturally exiting parallel runner or use it to excuse
missing cleanup.

Changes to timeouts, heap limits, worker configuration, test inventory, coverage,
or guard baselines need evidence and explicit review, not incidental edits in a
feature PR. Use an isolated hook timeout only when measured cold startup warrants
it; do not silently relax every test's timeout.
