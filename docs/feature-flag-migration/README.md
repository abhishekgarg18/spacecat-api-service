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
Extensions receive their own argv, ledger/artifact access and cancellation; their ordinary output
is restricted to a count, not arbitrary handler data. This package has no new-store
writer. Import uses only approved management APIs, create-only conditions,
immutable generation/parent revision guards, exact receipts, and import-time
resource validation; none of those writes is implemented here.

No CLI-selected plugin module, generic SQL executor, additional service, signer,
gateway, isolated issuer, evaluator, mirror, dual write, or provider fallback.
No automatic wave prepare/freeze/invalidate/release/commit or force mode.

## One logical ledger and inventory inputs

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
