# Retained unit-test memory

Follow the [testing policy](testing.md) when changing mock lifetimes. Prefer real
logic, existing injection, or a narrow client/factory stub; reuse an expensive
mocked graph only within its owning suite, with fresh sandbox-owned test state.
Reconsider shared real fallbacks if their modules acquire mutable global state.

Keep production code, worker/heap settings, discovery, network protection, and
coverage gates unchanged while evaluating a test-memory refactor.

## Attribution hook

Run the retained hook separately from ordinary memory/runtime measurements:

```bash
ESMOCK_MEMORY_PROFILE_DIR=/absolute/path/outside-the-repo \
  npm test -- --node-option expose-gc --require ./test/fixtures/esmock-memory-hooks.mjs
```

Set the environment variable before loading the module. Without it, importing
the fixture does not install an observer. The hook remains opt-in; the normal
unit suite runs its focused canary and regression tests, not full profiling.

The hook observes esmock's internal `mockKeys` registration map without wrapping
its caller-sensitive public function. A `Symbol.for` registry installs only one
observer per process, even if a diagnostic imports another module copy. Keep the
canonical module path above; duplicate-copy and URL-encoded-path regressions
protect attribution without depending on any workflow file.

The canary verifies that two real fixture imports register two graphs. This is
not a supported esmock API: rerun/review it after dependency updates. A graph is
not an individual retained module or a byte allocation. Counts cover execution
between file root hooks, not every import during collection.

Each worker writes JSONL with:

- File, target, call-site, and fresh-graph registration counts.
- Heap before/after optional forced GC and the resulting delta.
- RSS in bytes, plus a Linux `pssBytes` snapshot from `/proc/self/smaps_rollup`.
- `pssBytes: null` and an explicit reason when PSS is unavailable; absence is
  never represented as a zero-memory measurement.

These are per-file snapshots from individual workers. They are **not synchronized
aggregate peaks**; do not sum snapshots taken at different times to claim a peak.
Heap deltas are prioritization signals, not exact allocation attribution: module
caches, fixture lifetimes, and coverage also contribute. GC, stack capture, and
PSS reads change timing, so do not use this diagnostic run as a speed benchmark.

## Comparing revisions

For future whole-process-tree memory measurements:

1. Select fixed baseline/candidate revisions. Record runner, Node/dependencies,
   worker count, per-process heap ceiling, coverage settings, and test inventory.
2. Use the same canonical runner configuration and unchanged `npm test` command
   on both sides. Install dependencies before starting the measured interval.
3. Prefer **simultaneously sampled aggregate PSS** for physical-memory attribution.
   Read each live process's `Pss` from `/proc/<pid>/smaps_rollup` and convert kB to
   bytes. Retain RSS alongside it for continuity, and distinguish unavailable
   reads from exited processes and valid zero values.
4. Report sample intervals, missing samples, observer CPU overhead, and limitations.
   RSS sums count shared pages repeatedly. PSS apportions shared pages, but neither
   metric equals retained JS heap or a configured old-space ceiling. Historical
   RSS results must not be relabelled PSS or compared directly to a new PSS budget.
5. Run multiple sequential baseline/candidate pairs, reversing order in some pairs.
   Compare median and range, not a single favorable run. Scans are not atomic and
   short peaks can be missed; keep the observation method consistent on both sides.
6. Preserve test counts/assertions, source coverage inventory and thresholds, and
   clean worker termination. Count deliberate inventory-integrity changes separately
   from behavior tests. Retain raw samples, versions, logs, summaries, and coverage.

A sampler competes with the four test workers for CPU. Wall time with identical
instrumentation is supporting experimental evidence, not an uninstrumented
delivery-time guarantee. Measure observer cost and confirm runtime conclusions
with ordinary CI before making a speed claim or enforcing a performance budget.

## Evidence and ownership

The ad-hoc issue-specific workflow and Python sampler are not retained on main.
Completed run links, pinned revisions, dated results, and budget proposals live
on [issue #185](https://github.com/Adobe-AEM-Sites/spacecat-api-service/issues/185)
and [PR #288](https://github.com/Adobe-AEM-Sites/spacecat-api-service/pull/288),
not in this reusable guide.

The suite-refactor author owns before/after evidence and serial neighbor runs in
both orders plus parallel validation. Maintainers review remaining exceptions
and proposed budgets. Keep the exact legacy inventory shrink-only; helper-level
reloads in test bodies can still be expensive even when lint does not flag them.
Do not treat `esmock.purge()` as unloading Node's ESM module cache.

Fresh-module exceptions need a concrete module-state reason and narrow ownership.
Further candidates must be ranked with current data, not a stale table in this
guide. [#76](https://github.com/Adobe-AEM-Sites/spacecat-api-service/issues/76)
owns guard promotion; [#186](https://github.com/Adobe-AEM-Sites/spacecat-api-service/issues/186)
owns maintained aggregate-memory instrumentation, noise calibration, budget
agreement, and required relative/absolute performance enforcement.
