# Reviewed migration ledger and complete exporter (LLMO-9641)

Offline operator tooling, not a deployed migration or runtime feature provider.
The governing [platform design §12](https://github.com/Adobe-AEM-Sites/mysticat-architecture/blob/main/platform/design-feature-flag-service.md#12-implementation-postgres-migration-and-retirement)
and [MDS legacy controls](https://github.com/Adobe-AEM-Sites/mysticat-data-service/blob/c75d6332a28dccb5b894fd145e8283ef0050b858/docs/feature-flags/legacy-wave-controls.md)
remain authoritative. Frozen API v1 artifacts are unchanged.

## Ownership and one CLI

`tools/feature-flag-migration/cli.js` owns `inventory`, `ledger validate`, and
`export`. Its exported `runCli(argv, dependencies)` uses explicit injected
bindings and has no import-time side effects or ambient credential discovery.
A bare invocation has no live writer, names reader, or artifact-store binding;
unavailable bindings are explicit failures, never empty inventory/export.

LLMO-9642 registers only `dry-run`, `apply`, and `verify` in the same CLI's
`commands` array, as `{name, execute}`. Duplicate/replacement registrations fail.
Extensions receive their own argv, ledger/artifact access and cancellation. Legacy
results without their own `status` retain count-only output and exit0. New results
are closed `{status, code, count, reportRef?, recoveryRef?}` envelopes; the CLI
supplies `stage: "cli"` and prints no payload, actor, target or upstream error.
LLMO-9642 provides HTTP-client candidates for create-only import, explicit guarded
resume and post-seed verification. They use existing approved management APIs,
immutable generation/parent revision guards, exact receipts and current resource
validation. This package provides no raw new-store SQL/PostgREST writer,
standalone production bootstrap or automatic activation.

New command reports use these exact status/code pairs:

| Status/code | References and exit |
|---|---|
| complete/COMPLETE | acknowledged protected reportRef, no recoveryRef; exit0 |
| partial/PARTIAL | positive known-completed count and reportRef, no recoveryRef; exit1 |
| unknown/OUTCOME_UNKNOWN | prior acknowledged intent/progress reportRef, no recoveryRef; exit1 |
| unknown/ARTIFACT_UNKNOWN | existing client-pinned recoveryRef, optional prior reportRef; exit1 |
| blocked/UNRESOLVED or VALIDATION_FAILED | zero count, references optional; exit1 |

Counts are canonical nonnegative SQL-bigint decimal strings. `reportRef` is
exactly `{artifactId, contentDigest, cipherDigest}`; `recoveryRef` is exactly
`{allocatedartifactId, expectedcontentDigest, expectedbyteLength}`. References
are snapshotted, not storage-authority attestations. An uncommitted journal or
unknown write is never counted as durable progress. Artifact recovery does not
reconcile SQL outcome. Default command/error outputs and exits are unchanged.

No CLI-selected plugin module, generic SQL executor, additional service, signer,
gateway, isolated issuer, evaluator, mirror, dual write, or provider fallback.
No automatic wave prepare/freeze/invalidate/release/commit or force mode.

## Private prepared attribution and pre-apply inspection

The unused pre-apply candidate consumes the existing approved input → evidence
envelope → immutable capture ArtifactRef chain. Private target frames explicitly
carry `sourceId` (the legacy UUID domain) independently of `operationKey`, ordered
strictly by `(sourceId, operationKey)` within each reviewed source record. The
private format can represent finite fanout; neither key becomes a new-system flag
ID or authorization. V1 pre-apply rejects repeated `sourceId` operations: with one
destination flag and exact-pair preservation they address the same effectful slot,
not independent imports. This does not equate `sourceId` with `operationKey`.
The bounded merge join matches the exact raw-row digest and exported product/name
and org/brand pair. It never follows a moved brand, strips a brand, or computes an
old decision from an exported Boolean. Missing mappings block.

An operation reuses its verified export/reference metadata and makes one retained
export verification pass plus one ordered join pass, not one export per record.
Only bounded record metadata and an approved resource page are retained.
Pre-apply uses the current sealed technical-account management authorizer for
inspection and both separate import actions, named definition GETs, the existing
qualified resource inspector, and current comparison-context resource checks.
It performs no management writes, flag evaluation, preview or legacy RPC.

For planned absent roots, behavioral comparison is **deferred**, not passed or
counted. A protected intent may record completed pre-apply inspections while G2
count remains zero. After create-only seed, actual management preview verification
must pass before any wave readiness or reader change. The structural intent
primitive alone still proves neither pre-apply readiness nor authority.
Existing roots block this fresh-import candidate; saved-own-receipt reconciliation
and shared-root merge orchestration require their explicit guarded apply path,
not overwrite, guessed ownership or duplicate root creates. No routes are mounted
and no actual migration is authorized by these offline primitives.

## Unused create-only apply / explicit resume candidate

`applyPreparedIntent` accepts a previously returned protected checked-intent ref,
not an unreviewed raw snapshot or a new baseline. It fully revalidates the original
input/capture/wave/run bindings, exact attribution, current separate import grants
and resource relationships before the first write. Roots are serial create-only
POSTs; the importer validates the complete approved configuration and original
receipt digests/ID/ETag. All root receipts must be acknowledged in a retained root
checkpoint before guarded child PUTs begin. Parent IDs/revisions come from those
POST receipts, never a current-name GET. Optional saved root progress imposes its
original immutable ID/version/receipt/ETag constraints.

Resume is an explicit invocation. It replays the same approved operation stream
once so the existing API can recognize permanent receipts; it does not flatten
backward journal chains, discover a latest object, automatically retry a mutation,
or count the same operation twice in that replay. A transport/protocol ambiguity
stops immediately with OUTCOME_UNKNOWN and the acknowledged intent/progress ref.
Artifact UNKNOWN keeps only the existing client recovery pins; artifact integrity
is a different failure. A stopped root prefix may be retained but cannot unlock
children. Unsealed journals never imply SQL rollback.

Completion here means known mutation ACK/resume operations only. Actual post-seed
management preview comparison remains mandatory before wave/reader readiness.
No evaluation/usage, old-provider lookup, force mode, new RPC or receipt GET exists.

These are injected in-process candidates, not a shipped standalone production
operator bootstrap. They require the original principal minted by the existing
SpaceCat session-verification/current-Consumer identity adapter and narrow
management authorizer, plus an explicitly bound management HTTP sender. A decoded
JWT/DTO cannot satisfy the sealed-principal check. The synthetic tests use those
real identity/read-controller factories and mutation response vectors; vectors
are not native SQL or deployed IAM proof. A future standalone binding still needs
the qualified existing operational/API bootstrap; it must not obtain authority
from caller fields, invent a permission endpoint, or demand private raw flag
SQL/PostgREST credentials. No credential discovery, login/token minting or root
route activation is performed by this module.

## One logical ledger and inventory inputs

### Post-seed verification and explicit command registration

`verifyAppliedIntent` first validates the operator-held complete apply report,
original checked intent and full root/previousRef chain. Partial, UNKNOWN,
unsealed, discontinuous or altered index/count coverage is rejected before
preview. It stacks only bounded ref/range metadata (1MiB), then reads at most one
approved ACK page at a time; it does not collect every ACK or discover a latest
object. Original root IDs, edit/evaluation revisions, receipt-bound slot versions,
ETags and exact planned operation identities are checked, not just values.
Private root progress now retains the actual original `evaluationVersion` from
the API ACK; old incomplete private progress cannot be treated as verified.

Verification requires separate current `management.inspect` and
`management.preview` grants, not import permission. It uses actual preview only,
bounded adjacent same-context batches, full existing result validation, approved
recorded old outcomes and literal approved differences. Errors/unavailability
are diagnostic failures, never configured false. Counts are completed
comparisons, including a completed mismatch diagnostic; failed requests are not
counted. Detailed contexts/results stay in one backpressured protected report;
ordinary output remains the closed G2 status/code/count and opaque references.
Successful component verification still leaves reader activation held. Separate
HTTP calls do not claim one SQL snapshot, live freeze/IAM qualification or fleet
completeness. Shared-root/mixed-disposition inputs remain explicitly blocked
without writes rather than invoking a generic merge engine.

The existing CLI remains unbound unless an approved bootstrap explicitly passes
`commands: createMigrationCommands(bindings)` to `runCli`. There is no login,
credential discovery, caller-selected module, SQL identity or new endpoint:

| Named command | Explicit inputs |
|---|---|
| dry-run | `--input-ref <UUID>` and repeated `--record-id <UUID>` |
| apply | `--intent-ref <opaque JSON triple>` and `--reason <generic audit reason>` |
| apply, explicit resume | above plus `--resume`, optional `--root-ref <opaque JSON triple>` |
| verify | `--intent-ref <opaque JSON triple>` and `--apply-ref <opaque JSON triple>` |

An opaque triple is only `{artifactId,contentDigest,cipherDigest}`, never a file,
URL, token or customer payload. Byte/batch budgets come from the approved binding,
not CLI overrides. Production binding/identity qualification remains the ff-ready
boundary. Definitions close their already-validated immutable capture iterator
before yielding to root POST; no total-network-GET count or cryptographic-backend
qualification is inferred from this optimization.

The new unpublished JSON schemas live alongside the four tool modules:

- `ledger.schema.json`: redacted ordinary index, opaque record/artifact IDs,
  complete artifactRef (artifactId/contentDigest/cipherDigest), a separate canonical
  semantic recordDigest, fixed review/readiness codes, and access/completeness status for stored,
  source, runtime, and owner inputs.
- `protected-record.schema.json`: full protected reviewed semantic record,
  accountable/cleanup owners, exact source and consumers, evidence references,
  disposition, new contract where applicable, execution/recovery and review.
- `manifest.schema.json`: redacted completion reference and independent hashes/counts.

Each reference resolves to protected evidence, not a substitute for that evidence.
`reviewedRecord(index, entry, record)` validates common review readiness: exact
semantic digest/binding, all four sources complete with evidence, accountable
owner/review references, disposition/new-contract consistency, and deployment
evidence for every declared consumer. There is no consumer-count surrogate:
an explicitly reviewed data-only record can have an empty consumer list, but
absence/unknown/incomplete source evidence never implies that it is unused.

`importReady` additionally permits ONLY migrate/merge records with a new contract
and an import_ready index entry. Retire/business_state records can be structurally
valid and review-ready, including an evidenced empty consumer list, but are never
new-store-import-ready and must not create flags. A review-approved + blocked
index entry represents a reviewed non-import disposition. This field is import
eligibility, not retirement authorization. The future 9642 executor must branch
on the reviewed disposition and invoke import only for migrate/merge; no new
readiness enum, service, third ledger or signature is introduced.

The semantic recordDigest binds its exact protected record independently of the
artifact content/cipher digests. The complete closed artifactRef can be passed
directly to openVerified; no out-of-band receipt source is needed. An approved Boolean alone is
not import readiness. Incomplete/conflicting meanings, defaults, failure behavior,
contexts, mappings, deployed evidence or disposition block import. Do not select
a convenient default. Retire/business-state dispositions require an explicit
reviewed decision; they are not a shortcut for removing existing Serenity controls.

`namesSource.listDistinctNames` supplies a projection from an existing approved
investigative reader or protected source artifact. No new names RPC or SQL pool is
introduced; never fetch all target rows over HTTP merely to deduplicate names.
`discoverInventory` unions this input with source/default-only names,
runtime/configured names and owner-identified use. Every source has explicit
complete/partial/blocked/not-checked status and provenance. Rediscovery adds new
names and reopens reconciliation. Denied/unavailable access is never empty success.
`inventory` prints only product/name and completeness status, not IDs/values.

Use the canonical repositories from workspace `mani.yaml` once each: all
spacecat-* plus Elmo, Mystique and DRS, including MDS/workspace operational source.
Include scripts, runbooks, SQL/PostgREST, Terraform/config, auth/business guards,
onboarding/settings writers, workers, schedules/offloaded jobs and deployed
versions/identities. Source search results are candidates, not evidence of live
presence, provider, product, owner or complete deployment. Absence and zero traffic
prove neither non-use nor safe retirement. Unavailable roots stay not checked.
`fixtures/source-candidates.json` deliberately leaves product/provider/use and
disposition unresolved; the ticket's broader names and all four prompt-generation
controls are included. Historical/proposed `serenity_activated` is not inferred
from similarly named timestamps/results. LLMO-9644 owns live owner reconciliation.

## Existing writer interface and snapshot boundary

The injected writer exposes `sourceIdentityRef` and `rpc(path, body, {signal})`,
returning the real managed HTTP Response. The exporter only calls:

| Existing writer-routed path | Closed p_request fields, plus interfaceVersion="1" |
|---|---|
| `/rpc/wrpc_legacy_ff_export_begin` | waveId, expectedEpoch, manifestDigest, pageRows |
| `/rpc/wrpc_legacy_ff_export_page` | exportId, expectedEpoch, cursor |
| `/rpc/wrpc_legacy_ff_export_validate` | exportId, expectedEpoch |

`loadWave` resolves a reviewed protected wave reference, not a public raw-target
argument. The supplied wave retains the exact approved whole product/name keys
(maximum32); never widen a target-cohort request. `pageRows` is 1..500.
Writer identity/environment/role/schema, existing authenticated managed route,
outer statement timeout, HTTP/logging redaction and protected-store bindings must
be verified before an actual environment export. A matching opaque source label
in a fixture or the request's POST verb is not that proof. There is no replica or
enabled-only legacy compatibility GET fallback.

Each RPC is one transaction. Paginated HTTP calls do **not** share begin's native
PG snapshot. The admitted frozen epoch keeps the dataset repeatable. Pages are
stateless keyset reads; the exporter has no server advancing cursor/receipt stream,
hot-row progression, values cache or exactly-once audit claim. Initial implementation
performs no automatic HTTP retries. An interrupted export does not automatically
recapture, reset the cursor or replay a changed source.

The exporter independently verifies exact binding/cursor/strict unique ordering,
progress/EOF, all five row totals and rolling digest, then fresh-validates on the
writer before completing a protected artifact. A page may end early on byte limits;
EOF may accompany rows. An empty wave has zero stored-row counts and H0. SQL counts
are total/true/false/brand/organization, **not an absent-target universe**. Unset
remains no row; never synthesize enrollment or an assignment for absent targets.

## Exact bytes, ordering and bounded memory

`legacy-rows-v1` is the nine-cell row array:

```text
[id, organization_id, brand_id|null, product, flag_name, flag_value,
 created_at_text, updated_at_text, updated_by|null]
```

Page payload is a JSON-array **string**. Verify its SHA256 over exact UTF-8 bytes
before interpretation. The small JSON string/escape/depth scanner retains each
original row-array substring; `JSON.parse` separately validates its scalar cells.
Do not reserialize parsed rows to claim PostgreSQL's comma-space bytes. Preserve
UTC/ISO timestamp text/full native precision without Date conversion; source IDs,
times and updated_by are provenance, never new ETags/IDs/authenticated actors.
False/true, null brand, empty/Unicode/valid controls and literal backslash-u0000
remain distinct. Reject decoded NUL, not literal escaped text.

```text
H0 = SHA256(UTF8("legacy-ff-rows-v1"))
Hi = SHA256(Hprev || SHA256(UTF8(exact_row_text)))  # raw32-byte operands
final = lowercase_hex(HN)
```

Order is product, C-collated flag name, UUID. Compare UTF-8 bytes, not localeCompare
or JS UTF16 lexical order. Counts/epochs are checked lossless native bigint decimal
strings, never rounded JS numbers. Responses are capped on actual received bytes
before JSON parsing; malformed UTF-8 and SQL error/refusal envelopes fail explicitly.

One sequential bounded page plus fixed hash/counters/last-key state is retained.
Protected NDJSON frames contain descriptor, exact pages, separate target
observations and final validation. Every artifact write is awaited for backpressure;
there is no dataset-sized evidence array. This serializer bound is not native
visited-row or production capacity proof. MDS owns native query/index/locking
qualification. Fixture byte vectors are synthetic native-profile examples, not a
new native SQL/deployed test.

## Exact source targets and business preservation

Keep `(organization_id, brand_id|null)` exactly. An optional injected existing
resource lookup adds separate protected observations: current_pair, nonexistent,
wrong_owner, lookup_unavailable or not_checked. A failed/missing lookup never
means deleted. No remapping to current org, stripping brand, copying to destination,
guessed primary site, automatic enrollment or fabricated permanent tombstone.
Even a current export-time pair must be revalidated at import commit; the legacy
row fence does not freeze resource metadata forever. Historical/conflicting rows
cannot seed live state without an explicit reviewed disposition.

Preserve all existing Serenity on/off controls, brand-over-org and historical org
fallback, default-off, off != reset, Brand24 transactional revocation/no-regrant,
shared_primary_sites org-only and derived business safeguards. LLMO-9974 tracks
end-to-end parity. This package changes none of those existing paths.

## Protected artifacts, errors and recovery

`createArtifactStore({backend, policy})` requires explicit opaque policy/encryption/
access/retention references and a backend that performs real protected create-only
operations. The backend supplies `beginCreate` (write/complete/abort) and
`openVerified`, plus authorized recoverReference metadata readback. Readers can supply
just artifactId/contentDigest/cipherDigest from
the redacted reference; the backend resolves and checks its own retained metadata
under the bound policy, without copying private receipts to ordinary output. It must authenticate the entire immutable retained object before
exposing plaintext, not return unauthenticated decrypt.update chunks. There is no
plaintext filesystem backend, ambient cloud chain or guessed production key/bucket.
Receipt validation is an interface check, not a deployed-policy attestation.
The test-only compatible backend uses standard AES-256-GCM, synthetic keys,
owned ciphertext files and explicit cleanup; it is not production retention or IAM.
Its two-pass read assumes no concurrent mutation between whole-object verification
and streaming. Read-only file mode is hygiene, not adversarial immutability proof.
Actual backend bindings must authenticate the entire immutable object before
returning any plaintext. A wrapper end-of-stream hash would not provide that
pre-exposure authentication, and no dataset-sized production plaintext buffer
or new crypto format is introduced.

Source rows/target IDs/values, full descriptors, semantic defaults/disabled values,
comparison payloads and receipts stay encrypted/access-controlled with retention.
Ordinary index/manifests contain only opaque references, digests and redacted
summaries/counts. Ordinary errors use fixed stage/code; only ARTIFACT_UNKNOWN also
returns a closed, frozen recoveryRef with the allocated artifact ID and locally
computed expected content digest/byte count. These are client hashes/counts, not
returned backend receipts or targeting data. Never include raw upstream errors/causes,
body, headers, env or credentials.
Do not put real payloads in repo/browser bundles. Test subprocesses use a clean
explicit synthetic allowlist environment, never inherited env dumps/diagnostics.

Refusal, schema/epoch/hash/count/cursor mismatch, denial, size/deadline/lock error or
lost outcome produces no accepted completion. Abort only an owned pending write;
if the backend throws before a valid acknowledgement, report ARTIFACT_UNKNOWN
with recoveryRef containing exactly allocatedartifactId, expectedcontentDigest
and expectedbyteLength. The allocated ID is captured at creation; the hash/count
are computed from the bytes written by the client before completion is requested.
No returned receipt, source target or backend error is echoed.

A received invalid/binding-mismatched acknowledgement is ARTIFACT_INTEGRITY with
no automatic recoveryRef. Neither outcome proves rollback: retain potentially
committed objects, never retry completion, overwrite or abort/delete them.

openRecovery snapshots the exact client pins, looks up metadata only by that
allocated ID under the same backend/policy, and requires ID, contentDigest and
byteLength to match all client pins BEFORE calling backend.openVerified or
obtaining any plaintext. Only then may the backend authenticate the entire
immutable object before returning the stream and complete artifactRef. Correct
lost-reply bytes recover; missing, denied, substituted self-consistent storage,
wrong-length metadata/pins and selector mismatch fail explicitly. A second valid
same-plaintext/length object cannot substitute for the allocated object.

There is no third receipt ledger, signer, new crypto format, production plaintext
dataset buffer or wrapper-end-hash authentication claim. Readback does not approve
a wave or renew an invalidated baseline. Successful final validation is an
observation, not permanent authority: later import/verification needs fresh checks.

A successfully rejected frozen write does not invalidate/pause. Actual bypass or
emergency change does; stop and require audited operator resolution/new manifest
approval, never replay. Exact serializer-version refusal is operational unavailability,
not proof of a row breach. Preserve MDS's documented per-operation mixed-fault order
and raw55P03 queue errors without bypass. No automatic release/private metadata edit.
After new_only, guards/release ban remain permanent and invalidated old manifests
cannot create a renewed valid baseline. Only existing separately authorized
precommit recovery is available; postcommit recovery stays on new data.

## Gates and unqualified operational boundary

The normal full unit suite executes the migration-tool correctness tests through
its existing test-file glob, guard, workers, heaps and timeouts. Its normal c8
include remains the original source-only configuration: it does NOT currently
enforce coverage of the migration-tool modules. Focused additive tools coverage
is measured and retained as local evidence, not claimed as an installed CI gate.

The optional normal tools-coverage rollout is deferred to LLMO-10185. That work
requires the existing repository-owner reviewed metrics rollout and actual
compatible profiles; it is not a new migration prerequisite. No thresholds,
commands, enforcement modes, workflows or baseline policies are changed here.
https://jira.corp.adobe.com/browse/LLMO-10185

The repository type configuration also does not strictly check these tools;
this is not an SDK d.ts change.

LLMO-9644 owns the actual approved-source composition/bindings and running this
reusable exporter through its reconcile.js work package; those are not a new
backend-infrastructure project in this component.
https://jira.corp.adobe.com/browse/LLMO-9644

Run the four `test/tools/feature-flag-migration/*.test.js` files through the normal
explicit-file guarded runner, then the full normal API suite and mandatory strict
lint-staged/full lint, docs:lint, type-check and staged whitespace gates. Inspect
actual current coverage for these tools. Mutants exercise omitted final validation,
changed bytes/counts/false/brand/cursors/epoch/schema, complete-looking truncation,
privacy/unknown outcomes and blocked semantic records; fixture compatibility is not
native SQL proof. Preserve runtime/source/lock/frozen v1 and review exact source
locally before publication through the standard PR/CMR/current-head CI flow.

Actual deployed writer/ACL/logging/HTTP/gateway/lifecycle coverage and protected
artifact encryption/key/access/retention bindings are **not qualified** by this
component or offline fixtures. Context-only brand owner moves remain NOT ADMISSIBLE
until actual coverage/suppression is verified. Actual environment inventory/export,
production reader/value migration, fence activation, promotion and notification
require their separate release/operator inputs. No such operation is authorized here.
LLMO-9679 owns final deployed denial observation and destructive retirement; this
package does not retire the old provider or grant ordinary consumers raw storage.


## Offline reconciliation composition (LLMO-9644)

`reconcile.js` is a small injected composition module, not an executable or a
new service. `createReconciliationBindings(context)` supplies `reconcile` and
`exportApprovedWave` to the existing `runCli`. The same CLI adds:

```text
ledger reconcile --input-ref <opaque UUID>
```

Bare/unbound invocation refuses. There is no environment/credential discovery,
arbitrary module loader, storage pool, signer or second CLI. The trusted existing
operator bootstrap supplies explicit clients and protected input resolution.
The 9642 dry-run/apply/verify registration seam is unchanged.

### Protected input and evidence

The input ref resolves to an authenticated protected JSON object (actual read
bounded to 1MiB), with closed fields: schemaVersion="1", inputRef, environment,
sourceIdentityRef, index, inventoryInputs (source/runtime/owner snapshots in the
641 shape), keys, repositories (name/commit or unknown), evidence and exports.
An export entry is artifactRef + exact wave + approvalRef. Export coverage scopes
must be disjoint; overlap is refused, not silently counted twice. It names an already
retained artifact, **not an instruction to contact or freeze its source**.

Evidence refs resolve to protected bounded manifests, not fake UUID proof.
Aggregate manifest metadata is capped at 1MiB; large capture bodies stream,
not an in-memory list of every row digest. Resource evidence binds the exact
source-artifact content digest.
Each manifest has schemaVersion, reference, kind, environment, sourceIdentityRef,
scopeDigest, ownerRef, subjects and an actual capture artifactRef. The capture
is authenticated by the existing backend and its stream/digest is checked without
accumulating the dataset. Subjects bind source names, repository/deployed consumer
locators, required SQL/lifecycle routines, or semantic-record/support/sign-off
references. Missing captures cannot become proof of completeness or approval.
Consumer deployment evidence must match the reconciliation's source identity as
well as its exact repo/commit/path/role. Routine and visibility selection uses the
first individually complete, source-bound manifest; incomplete or foreign-source
manifests cannot shadow a later qualified capture. Partial subject lists are never
unioned into a complete proof.

Code can check capture/binding integrity, not attest live ACLs or human identity:
real qualification and the authority behind supplied owner evidence remain
mandatory operator inputs, not declarations this package approves for itself.

The scope digest binds exact environment/source and canonicalized key/repository
metadata. It never reconstructs PostgreSQL row bytes. The existing original
artifact, raw page payload, counts, rolling digest, snapshot/epoch and fresh
validation are streamed and rechecked. This makes no new writer request and no
shared-HTTP-transaction or permanently-valid-snapshot claim.

One additional protected candidate receipt contains closed NDJSON frames:
header, evidence, repository/name/record/target deltas, optional bounded resource
query capture, export bindings and exactly one terminal candidate. Its schema is
`schemas/reconciliation.schema.json`. Detailed queries/targets remain protected;
ordinary output carries only fixed stage/code/count, closed artifact reference
and cleanup status. No per-row artifact/HTTP write or third receipt ledger.

The terminal is always **candidate**, with ownerSignoff="required". Even zero
unresolved counters cannot self-accept, enroll, import, overwrite new data,
authorize a wave or prove live completeness. Captured prior owner sign-off binds
its exact semantic-record digest; it is not approval of the newly produced
candidate. The migration lead/flag owners must approve that exact version through
their existing process. Retire/business_state never create flags, and evidenced
empty consumers remain allowed under the existing common-review contract.

### Explicit export, not automatic export

The composed existing `export --wave-ref` path requires `resolveWave`, captured
frozen/export approval bound to the exact wave/epoch/manifest and migration-lead
reference, and a separate `authorizeExport` **function capability**. That function
must use actual application/operator authority and return its bound managed
writer source, not a JSON Boolean. Missing/wrong input or capability refuses
before any begin/page/validate RPC. The server still checks current admission,
principal, serializer, schema and epoch; an old approval is not eternal authority.
The 641 primitive API/point callback remains compatible for existing injected
callers; it does not itself implement application authorization. Real operator
composition must supply the guarded binding, not bypass it with raw credentials.

The 641/644 reconciliation composition does not construct an S3/crypto backend,
fetch a key, issue a token, prepare/freeze/invalidate/release/commit a wave, or
implement an evaluator/importer. The separate 642 apply/verification modules
provide management-HTTP client candidates, not a raw storage writer or automatic
activation of that composition.
The one-GET ciphertext-spool option is only a pending engineering recommendation;
no provider, SDK dependency, spool, cloud binding or operational qualification is
implemented or selected by this offline change.

### Page inspection and explicit bounds

The optional `resourceInspector.inspectPage` is mutually exclusive with the
existing point callback. The exporter validates the complete bounded row page,
count/order/scope/cursor before invoking it with unique original org/brand pairs.
It preserves the point path and original payload/UTF-8 checksum framing.

`createPageResourceInspector` uses injected existing writer-routed PK projections
only: organizations(id), brands(id,organization_id), with bounded id=in chunks.
It requires explicit row/encoded-URL/actual-response-byte/deadline limits. Exact
Content-Range/exhaustion, requested/unique IDs and qualified visibility evidence
must hold before omission means nonexistent. Missing RLS/visibility evidence,
denial, malformed/truncated response or timeout is lookup_unavailable, never a
missing resource. No per-row retry/fallback, old-owner filter, inner-join omission,
soft-status policy, primary-site inference, remapping or enrollment transfer.

Current pairs are observations, not a frozen resource snapshot or import-time
permission. All maps are current-page bounded; only ledger/distinct-name/evidence
metadata grows with the reviewed input, itself explicitly bounded. This is not
native visited-row, production capacity or all-caller coverage evidence.

### Lifetime, recovery and readiness limits

Every composed operation calls `disposeOwnedBindings` in its cleanup path.
Cleanup failure cannot mask a primary error/UNKNOWN client pins or turn an
acknowledged candidate into a fictitious rollback. A known candidate remains
referenced with cleanup="unavailable" if cleanup failed. UNKNOWN completion
retains its 641 client-ID/hash/length pins and potentially committed object; a
received bad acknowledgement remains INTEGRITY/no automatic ref. No blind retry,
overwrite, retained-object abort/delete or raw backend error is introduced.

If a composed export has already returned a valid acknowledgement but its later
re-read or candidate write/completion fails, the failure also retains a closed,
frozen `retainedExportRef` containing only that known export's artifactId,
contentDigest and cipherDigest. The primary stage/code remains unchanged. A
candidate UNKNOWN retains its separate client-ID/hash/length recoveryRef; a bad
candidate acknowledgement remains INTEGRITY without a candidate recoveryRef.
Neither can erase the separately acknowledged export reference. Before receiving
an export acknowledgement, no retainedExportRef is fabricated. `reconciliationFailure`
is the composition's closed formatter for direct callers and the same CLI; it
delegates primary error/privacy handling to the unchanged 641 safeFailure and
never forwards an ordinary error property, backend receipt or target. Keep both
object identities distinct, recover under the approved backend policy, and never
repeat export, abort/delete retained objects or claim a candidate was accepted
merely because the earlier export is recoverable.

A later independent reconciliation does not auto-trust a previous candidate's
resource frames as new approval. Its explicitly reviewed resource evidence
manifest must bind the retained export digest and the actual protected capture
reference, which can reference that retained candidate. This is the existing
evidence-binding boundary, not a per-chunk artifact, new receipt ledger, automatic
signoff or substitute for fresh import-time resource validation.


Use the existing synthetic encrypted backend only for fixture evidence. Its
pre-authentication/immutable-object contract is unchanged. Actual writer role,
outer SQL deadline, schema/cache/logging/HTTP route, complete names/deployed SQL
catalog and lifecycle coverage, current resource visibility, encryption/access/
retention and per-environment owner approvals remain unqualified here. The
context-only move gap remains NOT ADMISSIBLE without genuine coverage/suppression.
LLMO-9644 is not complete merely because these offline component checks pass.

Distinct-name projection metadata is bounded to 1MiB before union construction;
duplicate stored projection names or over-budget data are refused, never
truncated or treated as complete. This is a private component input bound, not
a new public flag-count cap. Raw falsy bootstrap rejections remain failures;
disposal cannot turn them into a successful candidate response.
