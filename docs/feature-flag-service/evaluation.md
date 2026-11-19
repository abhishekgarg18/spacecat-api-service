# Private server evaluator and writer adapter (LLMO-9628)

Implementation, not activation. Frozen wire authority is API commit
`6f9d01c8407d7eb7a6d3176c23f673191e6c8f6c`; architecture authority is
`mysticat-architecture/platform/design-feature-flag-service.md` at `5f9b770a`.
The ordinary encapsulation/grants decision supersedes the old isolated-signer
paragraph in the ticket. This module adds no HTTP endpoint, authentication,
provider selector, SQL engine, direct SQL pool, migration or release binding.

## Trusted in-process interfaces

```js
const storage = createPostgrestAdapter(trustedRuntimeContext);
const evaluator = createEvaluator({ storage });
// ff-auth has already normalized and authorized exactly this supplied context.
const { results } = await evaluator.evaluate({ context, flags }, { signal, deadline });
```

Import factories from `src/feature-flag-service/storage/postgrest-adapter.js` and
`evaluation/reader.js`. `deadline` is the caller's absolute millisecond deadline;
it can shorten, never extend the private request budget. Context UUIDs must
already be lowercase. No omitted brand/site/viewer/product fields are inferred.
Authentication/resource authorization must run afresh before evaluation or
validator consideration; these internal modules do not grant tenant authority.

`evaluateSnapshotFlag(selection, context, snapshotFlag)` is the pure reusable
projection. `evaluateSnapshot({context,flags}, snapshotResponse)` additionally
checks complete selection coverage and consistency within that coherent unit.
Results use the existing typed v1 success/error/provenance shapes. Full names,
including ordinary JavaScript property-name text, are data. Scalar string bounds
count Unicode codepoints; actual U+0000 is rejected without changing valid text.
No runtime JSON/schema file loading or TypeScript runtime is used. Co-located
JSDoc and `// @ts-check` are covered by both normal repository type-check tiers.

Precedence is disabled, managed brand, managed organization, active-scope Boolean
choice, first ordered matching rule, typed default. Conditions AND together;
literal `in` is not a pattern. Missing dimensions do not match. Group conditions
are reached lazily: valid missing group observations cause `GROUP_UNAVAILABLE`
only when required, not before a higher-priority decision. A malformed overall
DTO is distinct from that valid missing-observation sentinel. No new unavailable
wire variant is invented.

`evaluationRevision` preserves decimal version strings (including bigint values
above JavaScript's safe integer range), applicable managed slots/permanent
absence, the active applicable choice and only actually reached positive/negative
group observations, canonically sorted/deduplicated by group ID. Flag ID is the
separate immutable generation identity. No metadata/edit/capability/usage/shared
cohort counter enters the revision. Stored governing timestamp text is preserved;
comparison uses exact Gregorian microseconds, not rounded Date milliseconds.

## Storage and failure boundaries

The adapter exposes named methods for exactly the 24 v1 RPC families in
`contracts/v1/rpc-families.json`; it exposes no arbitrary RPC, CRUD, SQL or client.
Requests and responses are checked against explicit strict DTOs using the already
present production Zod dependency. Frozen JSON Schema fixtures/Ajv are independent
test oracles, not runtime dependencies. SQL enforces persistence, lifecycle,
conditional and audit invariants; JavaScript alone owns general evaluation.

The existing writer factory qualifies the configured URL and replaces
`data-svc-balanced.internal` with canonical `data-svc.internal`. All reads and
writes use its pooled, noncached HTTP transport and the public wrapper schema.
POST by itself is not writer routing. There is no balanced/replica fallback,
redirect following or new connection pool. Only explicit local/test runtimes may
use the qualified loopback test path. Credentials come from trusted runtime
configuration, never from targeting labels or an SDK request.

Accepted MDS source is merged `25ae46b593689d28ffd2d1d8c73c3a838756b574`, tree
`99c3022e84fdd636c814110d459b8551850bbcf4`. Its snapshot wrapper and shared reader
are a single STABLE SQL statement; assignments and group ledgers retain permanent
negative versions. Its SQL eagerly projects referenced groups coherently. The JS
evaluator selects reached dependencies from that result; it makes no additional
group/discovery reads. Separate HTTP calls are never described as one snapshot.
Separate chunks may observe different commits, but each returned flag is coherent.

Private provisional ceilings are 256KiB request, 1MiB response, 25,000 comparison
work, 5s request deadline and at most two in-flight storage calls. Response streams
are byte-bounded before JSON parsing. Chunking preserves whole per-flag snapshots;
a storage work/payload failure can split a multi-flag unit. Partial/duplicate or
unrequested responses fail explicitly; no public database-derived flag-count cap
or truncation is introduced. Serialization/deadlock/lock contention permits at
most two **read** retries after 25/75ms within the original deadline. Unknown
storage outages do not become not-found/false. Mutations never auto-retry.
Actual database statement/lock limits remain MDS-owned (2s/250ms); production pool,
workload and transport limits need real environment qualification before use.

A successful/no-op choice write includes its saved slot and same-write
`evaluationSnapshot`. Pass that snapshot directly to the pure evaluator with the
exact path target: no postcommit snapshot read or usage call. A saved choice need
not be the effective winner. If a valid success acknowledgement is received but
snapshot validation fails, the adapter error retains `outcome: "committed"` and
the validated `savedChoice` when available. Lost/malformed transport outcomes
remain `"unknown"`; neither error proves rollback. Downstream authorized settings
handlers own the pinned unavailable marker/reconciliation response. Never log
saved-choice state or a raw error payload.

Usage is explicit and separate:
`storage.recordUsage({contractVersion:"1",flagIds}, {signal,deadline})` returns
`{recorded:true|false}`. A failure emits only the fixed diagnostic code
`fflags.usage_write_failed` and cannot invalidate a previously valid decision.
Evaluation, preview and same-write projection do not invoke usage implicitly.

## Validation and evidence boundaries

Focused guarded tests are the six files under
`test/feature-flag-service/{evaluation,storage}/*.test.js`. They exercise real pure
logic, frozen DTOs and the actually consumed pooled HTTP boundary; they do not
prove a deployed ALB, role binding, database transaction or production capacity.
Run the normal repository lint/docs/type-check/full-unit/hook gates before commit.

## Separately allocated native lane (not ordinary IT/CI discovery)

The committed entrypoint is
`test/it/postgres/feature-flag-evaluator.native.js`. Its `.native.js` suffix is
intentional: the ordinary PostgreSQL `*.test.js` discovery does **not** import or
run this allocated G4. It is not automated native CI coverage, and ordinary unit
or IT success is not a substitute for explicitly qualifying this lane.

After an owning runner has completed the setup below and supplied the explicit
synthetic-only child environment, execute this exact command from the API root:

```sh
node --max-old-space-size=512 node_modules/mocha/bin/mocha.js \
  --no-package --no-config --no-parallel --forbid-only --no-exit --timeout 10000 \
  --require test/unit-network-guard.js \
  test/it/postgres/feature-flag-evaluator.native.js
```

The entrypoint registers its existing assertion plugin itself; `--no-package`
and `--no-config` prevent the shared Mocha setup from loading ambient dotenv.
The owning runner supplies explicit `HELIX_FETCH_FORCE_HTTP1=true`, synthetic AWS
values with metadata disabled, and synthetic Xray-disabled settings, rather than
inheriting them from a bootstrap.

Do **not** add the ordinary PostgreSQL harness/config: it starts unrelated
services and does not own this fixture. There are no skipped tests or changes to
ordinary discovery, ignore lists or compiler policies.

### Required owned setup, source and runtime contract

This entrypoint currently qualifies the **Darwin/Docker Desktop** local lane,
with native Linux ARM64 containers. In particular, its existing measurement-path
guard requires `/private/tmp/...` or `/private/var/folders/...`; this is **not** a
general Linux-host/CI portability claim. A portable private-TMP guard requires
separate review rather than silently relaxing the current test.

The owning external runner must establish and record all of the following before
invocation; the test's source-label input is not itself proof of SQL provenance:

1. Supported Node **24.21.0 / npm11.19.0**, normal immutable lock installation,
   no copied dependencies, a clean allowlisted child environment with synthetic
   test credentials and no `.env` loading. Use an owned mode700 private temporary
   directory and mode600 evidence/credential files; never log tokens or raw
   environment/error payloads.
2. One uniquely owned ordinary Docker bridge (`Driver=bridge, Internal=false`),
   never a shared network, and at most the two cached immutable ARM64 images:
   PostgreSQL ID `721873c34ceb9f8d8fc265984940dc982404c105f19ad51be9fdc5970a6080ea`
   and PostgREST14.4 ID
   `00c1ec8a9339f52a7e765cb3bd3ab5b001f0b5dd954cfb69b43b9de494a9a0aa`.
   No image pull/build, proxy, tunnel, S3/vendor service or external request.
   Ordinary bridge egress is possible; this is not hardened egress isolation.
3. PostgreSQL1CPU/512MiB/memory-swap512MiB/PIDs128, explicit256MiB PGDATA tmpfs,
   actual rw/tmpfs backing proof and **no host SQL publication**. Verify final
   owned PID1 `postgres` plus in-container TCP readiness before any database DDL.
   Qualify exact PostgreSQL16.15/aarch64, UTF8 encoding, `LC_COLLATE=C` and
   `LC_CTYPE=C.UTF-8`, actual Unicode/emoji roundtrip and C ordering versus Node
   UTF8 Buffer ordering. This does not equate C with C.UTF-8 or attest production.
4. A fresh database `fflags_9628` with only the resolved native organization and
   brand keys used by the accepted MDS fixture: organization UUID primary key,
   brand UUID primary key, owning-organization FK and unique owner/brand pair.
   Use the ordinary synthetic PostgREST roles and legitimate installer authority.
   Apply the actual UP portions, transactionally and in this order, from MDS
   `25ae46b593689d28ffd2d1d8c73c3a838756b574`, verifying exact Git-blob SHA256:

   | Migration | SHA256 |
   | --- | --- |
   | `20261113120000_fflags_core.sql` | `35f10c9946cb729af404916e215f914f269425882e4a8d2cb1294e9f9ead12fb` |
   | `20261117010000_fflags_resource_locks.sql` | `34178e5cff972fb2cb1fc15bedf2847723d5e88638276a1761b12d79500bd9d8` |
   | `20261117020000_fflags_prefix_policy.sql` | `8bc8b6886d267a9ab3be8067189ae6546efc0e9324b0add587e53d99e2c48271` |
   | `20261117100000_fflags_groups.sql` | `c2a88191f65f5fc1a5f081b9d79cce9ca731e468d8e864564c873b6ecdd493da` |
   | `20261117210000_fflags_assignments.sql` | `a5fdc3caa5f65c47d1d8de2f8634f143a66b52875fc9669597b635c0a4ef27e5` |

   Bind actual snapshot/shared-reader/managed/choice/member function bodies,
   owners and volatility to that source, not a source-label assertion. Seed only
   synthetic organization `11111111-1111-4111-8111-111111111111` and its brand
   `22222222-2222-4222-8222-222222222222`. This is a minimal-key fixture, not a
   full-schema/dbmate inventory replay; the legacy flag table must be absent.
5. PostgREST1CPU/128MiB/memory-swap128MiB/PIDs64 on the same owned bridge, public
   wrapper schema, a synthetic authenticator with explicit `fflags_service`
   membership and a matching synthetic JWT. Reload schema cache before use.
   Persist requested/effective ports and safe process state. Require exactly one
   **127.0.0.1 ephemeral host port to3000/tcp**, no other publication/fallback,
   and prove readiness by the intended role's actual known snapshot RPC.
6. Existing15-second readiness and120-second whole-driver budgets, one serial
   Node512MiB-heap test process, source/runtime hashes before/after, no healthy
   source edits during execution. Supply these environment inputs explicitly;
   none is inferred from ambient customer/request labels:

   | Variable | Required value |
   | --- | --- |
   | `LLMO9628_TEST_PG` | Owned `llmo9628-<lowercase nonce>-pg` container |
   | `LLMO9628_TEST_HTTP` | Same owner's `llmo9628-<nonce>-http` container |
   | `LLMO9628_TEST_OWNER` | Matching `llmo9628-<nonce>` ownership label |
   | `LLMO9628_TEST_URL` | Verified `http://127.0.0.1:<published port>` |
   | `LLMO9628_TEST_TOKEN` | Private synthetic JWT selecting `fflags_service` |
   | `LLMO9628_TEST_MDS_SOURCE` | Exact full MDS source commit above |
   | `LLMO9628_TEST_MEASUREMENTS` | Owned private absolute Darwin-TMP JSON output path |

7. Always release lock holders before joining blocked readers. Independently
   verify full ID/image/owner/name, clean **all** known owned IDs even if a rich
   metadata probe fails, and never stop/remove unknown resources. Verify owned
   volumes/containers and the empty owned network absent, compare foreign
   baselines, delete only known synthetic credential files and retain receipts.
   Missing cleanup evidence is not a passing native gate.

Earlier native evidence ran the former byte-equivalent entrypoint before its
standalone rename. Transport/bootstrap/assertion changes require a fresh allocated
run and source/runtime receipt; do not relabel old results or claim automated CI.

The native gate reuses MDS's materialized-CTE/advisory-lock synchronization on the
unchanged native snapshot, feeds the actual returned snapshot to JS, and separately
checks real adapter HTTP read-after-kill. These are complementary proofs, not an
instrumented in-flight HTTP snapshot or deployed writer-routing certificate.
Its timeout gate requires real server SQLSTATE cancellation and post-server
version/value/audit readback; caller abort alone does not establish rollback.
Native results, actual timings/bytes, source/runtime hashes and cleanup receipts
must be recorded before PR claims. No production activation is authorized here.
