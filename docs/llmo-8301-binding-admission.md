# LLMO-8301: qualified primary-site binding admission

Tickets: [LLMO-8301](https://jira.corp.adobe.com/browse/LLMO-8301),
[LLMO-8295](https://jira.corp.adobe.com/browse/LLMO-8295).
Design/authorization: LLMO-8301 comments 58942329 and 58943301.
Publication-order correction plan: comment 58957298; required human data/DB/SRE
design review remains a pre-merge hold.

## Contract and failure posture

`assertPrimarySiteAvailable` performs transactional, point-in-time admission before
vendor work; it is **not a reservation**. `upsertBrand`, `updateBrand`,
`setBrandStatus` and scoped `persistSemrushBrandBinding` use the same database
writer, which revalidates eligibility and the exact candidate identity/version
while persisting parent metadata, primary binding, status and workspace together.
NULL expected version means create-only. There is no direct-write fallback.
NULL qualification revision is not an eligibility bypass: new sharing still
requires the latest visible, nonrevoked qualification and exact owner evidence.

New sharing requires same-organization, live target/owners, effective Serenity,
the organization-only `LLMO/shared_primary_sites=true` rollout switch, distinct
provisioned Semrush workspaces and the
current environment/org/site qualification revision. Pending owners count.
Provisioning preflight may precede the candidate workspace; final persistence may
not. Qualification records require explicit classic weekly/daily/manual/queued/
retry dispositions, evidence and approval for the exact existing-owner cohort.
Flags and pointers alone are not qualification. A new record or revocation must
not silently revive old evidence. The highest visible database-generated
`publication_order` defines authority, not publisher timestamps or commit order;
aborted allocations may leave gaps. The original nine publication input fields
and both RPC contracts are unchanged; backend manifest responses add the ordinal.

Security/data-integrity uncertainty fails closed: known domain conflicts remain
409, missing entities 404, unavailable admission 503.
Missing RPC capability returns explicit `retryable: false`; transient admission
failure remains retryable. Qualification must be restored before retrying its
rejection. Existing unshared/site-only eligibility policy is retained, but their
binding writes also require the successor RPC and exact versions.
Controlled, unshared
restoration uses exact-version upsert, never an opposite-binding retry.

Vendor work can succeed before the final transactional check rejects a changed
candidate/qualification. Such responses report incomplete persistence and scoped
recovery, not successful binding. No automatic workspace deletion: another request
may already have adopted even a workspace this request created.

An unchanged-site/status pending workspace-pointer checkpoint can remain after
vendor creation; activation still independently revalidates and may fail with
truthful pending recovery. An active shared brand's first workspace or changed
workspace is not an unchanged re-save and requires admission. Brand-scoped
sharing overrides do not enable an absent or disabled organization rollout.
Only the trusted environment threaded by the caller reaches either RPC; a
missing value remains NULL rather than falling back to ambient process state.
The admission transport participates in both base and strict type-check tiers.

## Write-path and acceptance matrix

| Path or criterion | Enforcement / evidence |
| --- | --- |
| By-name create; existing/pending identity | Controller pre-vendor admission; stable candidate ID, revision/version carried into atomic `upsertBrand`; controller and real HTTP/SQL integration tests. |
| Onboarding/upsert | Existing onboarding calls common `upsertBrand`, now with trusted environment; storage regression tests. No Claims/default changes. |
| Pending-to-active and generic status | `setBrandStatus`/`updateBrand` use exact-version writer; pending owners remain in cohort; storage, controller and real transaction tests. |
| Serenity activation, including no-market/bare-active | Shared pre-vendor preparation plus final `updateBrand`; no `Brand.save()` binding bypass; actual orchestration/lifecycle integration coverage. Unresolved site returns exact 503 before admission or vendor calls. Distinct target/anchor admissions retain their own revisions; the anchor pointer result advances target CAS only. Anchor 409/503 denials make no vendor/write/save calls. |
| Existing-brand workspace establishment, including one-market create | Admission before vendor mutation; org-scoped exact-version pointer write; services/RPC client retained through narrowed dependency bag; six single-market seam regressions. |
| Re-point | Admission before Semrush sync; atomic parent write before Semrush project-mapping relink; controller/storage and real transaction tests. |
| Administrative repair through supported update/status APIs | Same common writer and identity/version checks; storage regressions. Legacy direct database policy is explicitly not narrowed by this API change. |
| Eligible siblings: create, activation, re-point | Isolated PostgreSQL/PostgREST integration suite invokes real controller/storage/RPC and actual no-market activation dependencies. |
| Concurrent ownership/eligibility/identity changes | Independent database transactions and real API seams test stale versions, candidate identity, qualification/owner changes and rejected final persistence. Deletion between activation's site read and preflight yields typed `404 brand_not_found` before vendor work; both public error families preserve that token. |
| Pending/active owners, established anchors, provisioning | SQL integration plus controller/storage tests; final provisioned-workspace requirement is not replaced by preflight. |
| Rollout disabled, classic/unqualified, cross-org, deleted/missing targets | SQL and API negative cases; pre-vendor denials assert prohibited vendor calls were not made. |
| Storage/vendor failures and post-vendor rejection | Typed sanitized transport errors; no silent direct-write fallback; controller partial-state/recovery and vendor-negative regressions. |
| Qualification immutability and malformed input | Deployed table/sequence default grants replayed before migration; all nine immutable fields, ordinal injection and sequence resets are rejected. Real admit/write tests reject newer backdated revoked/malformed evidence and prove allocation-order authority under out-of-order commits. Original nine-field SQL/HTTP publication and revocation still work without sequence grants. Complete owner/slot evidence and approval-content negatives fail closed. Deterministically invalid brand metadata is rejected by the common RPC validator before vendor preparation. |
| Legacy unshared and site-only compatibility | Existing full regression suite plus dedicated real transaction cases. |

`test/it/qualified-binding/run.py` owns unique disposable containers and exact
fixture cleanup. Do not substitute the shared default Compose setup/teardown.

## Historical source pins and pre-review validation

API baseline: `82293faa71f96374a551b0d0c71d78224f43948f`, package 1.872.1,
Node 24. Installed dependencies remain data-access 4.41.1, DRS 1.16.1 and Project
Engine 1.24.1. No dependency or package-version changes.

The previously verified database v5.168.0
(`0ef1b98ff9c19a168da02ffc6c869fce1a6a4985`) and now-published source release
v5.169.0 (`4adf01cf46c089751d6b95300a327d9cf4daee6f`) do **not** contain these
successor RPCs. The latter adds traffic-type support and the sharing-policy
documentation; its release/promotion metadata is not a deployed-runtime receipt.
The dependent database change adds
`brand_primary_binding_qualifications`, `wrpc_admit_brand_primary_binding` and
`wrpc_write_brand_primary_binding` in migration
`20261020160000_brand_primary_binding_admission.sql`, without replacing the
legacy RPC or reintroducing uniqueness.

Historical local API gates recorded before the MysticatBot remediation below:

| Command (with `mise exec node@24 --`) | Result |
| --- | --- |
| `npm test` | 27,145 passing, including admission-contract, typed missing-candidate/constraint-diagnostic, trusted-environment and distinct-anchor regressions. |
| `npm run lint` with `ESMOCK_GUARD_STRICT=true` | Pass. |
| `npm run type-check` and `npm run type-check:strict` | Base and strict tiers pass. |
| `npm run docs` | Pass; 255 existing warnings. Generated HTML excluded from this change. |
| `npm run build` | Pass using synthetic VPC/account IDs; local bundle only. |
| `npm run test:bundle` | 28 passing. Initial concurrent full-suite run timed out one unchanged 2-second index test; isolated final rebuild/run passed without changing timeout. |
| `npm run test:files -- test/openapi-contract/primary-site-admission.test.js test/openapi-contract/serenity-api.test.js` | 76 passing. |
| Real controller/PostgREST/PostgreSQL seam (command below) | 32 passing against the final companion migration. Explicit missing/false rollout, brand-override rejection, first-workspace admission, concurrent deletion and late revocation recovery are covered. |

Focused storage/controller/transport/contract gate: 1,126 passing.
That pre-review correction changed only tests and this evidence document;
the later MysticatBot corrections below also change runtime source.
The documentation/build/bundle receipts above cover unchanged runtime source
at `301ec3aef80f240969a2fa0290c6d8d9993a7d55`.

Companion SQL verification: 257 admission cases;
the broader isolated `tests/integration/shared_primary_site` directory has
350 passing cases. Database units: 3,203 passing, 18 skipped, rerun after the
publication-order correction. Rollout tests cover
both lock-fencing directions and exact SQL/HTTP rejection codes. The final API
fixture used migration SHA-256
`54c514e6f4f759227451860d1119cc11a32e636aa00dbeca7463fc3eb8235f80`.
The inherited-grant/input regressions first produced 12 failures; complete
evidence-content cases then exposed 14 whitespace failures before the fixes.
Final real API tests assert exact rejection codes, retryability and zero
prohibited vendor calls rather than accepting any of several error statuses.
The final correction also reproduced the missing admission error token with
three failing focused units and one failing real activation race, then passed
all four after the fix. A full-suite run exposed a test-owned global Nock
expectation that counted another worker file's AWS fixtures; a deterministic
foreign-interceptor probe reproduced it. Restricting the assertion to the
admission host preserved its request checks and restored the full passing gate.
Four transport tests then reproduced ambient-environment substitution for both
RPCs when the trusted value was absent or NULL; all pass after removing that
fallback. The admission module is checked by both type tiers, and the companion
HTTP metadata matrix now pins the distinct NULL-name rejection message.
Four real SQL probes then reproduced admission and persisted-write revival of
older evidence after a newer backdated revoked/malformed publication. All four
now reject with exact qualification-unavailable 503 and unchanged brand rows.
Nineteen focused cases cover the ordering correction, effective grants,
out-of-order commits, original publication payloads and safe down/reapply.

Verification levels: Level 1 unit/edge cases and Level 2 contract/integration
seams are exercised locally. Bundle health/testing is a local-only smoke, not a
Level 3 deployed-path receipt. Level 3 deployment and Level 4 rollout monitoring
remain unauthorized; no production before/after numbers are claimed. The impact
hypothesis is fewer occupied-primary 409s for qualified siblings, measured as
eligible create/activation/re-point outcomes during an approved rollout, without
increased unauthorized vendor calls or invalid shared bindings.

Required pre-merge receipt: run the real API integration seam from this worktree,
using a dedicated clean data-service v5.184.0 checkout at immutable commit
`ca59fc77b7f53e1575ddba998faffe9708809a4a`:

```sh
PYTHONDONTWRITEBYTECODE=1 \
MYSTICAT_BINDING_DB_WORKTREE=/path/to/clean-v5.184.0-worktree \
/path/to/mysticat-data-service/.venv/bin/python test/it/qualified-binding/run.py
```

The linked PRs record the final database and real API integration receipts.
Run the runner's provenance tests first as documented in `test/it/README.md`.
Normal unit/PostgreSQL CI does not invoke this separate gate; its eligibility
and post-vendor409 cases require an explicit successful receipt, not a skipped
or collection-only run. This remains partial fixture proof, not a full-schema
released-image or deployed qualification claim.
Database `plpgsql_check` is not claimed green where the owned fixture lacks that
extension.

## Release hold and backout

This is a source transition, **not production admission or execution readiness**.
The published integration Compose image v5.184.0 pins locally verified admission
RPC capability. Hold API merge/runtime rollout until the successor is deployed
and both RPCs are verified in the target environment, the database
locking/performance design receives required human review, and approved scoped
qualification evidence is available. Local v5.184.0 integration evidence is not
a substitute for these remaining deployment, review, and qualification gates.
The RPC capability gate covers all brand creation and binding-sensitive writes,
including unshared legacy flows: an absent successor fails those writes closed
with 503, not just new sharing. Verify both RPCs before adopting this API build.
LLMO-8352 must carry the successor-adoption integration-gate receipt using the
real runner above; ordinary unit CI does not execute that disposable SQL seam.

`brand-execution-target.js` consumer guards remain unchanged. LLMO-8403 requires
pinned compatible deployed DRS/dispatcher/worker paths and durable A-only /
B-unchanged proof. LLMO-8296/DRS3505, LLMO-8337/worker59, LLMO-8405 and API214
adoption remain with their existing owners. LLMO-8404 is out of scope.

Keep the linked PRs operationally held, regardless of their draft status.
Use `[skip ci]`: the API push workflow otherwise
deploys feature branches to DEV. Hosted deployment CI is intentionally not run
without separate authorization. Local gates do not imply hosted/deployed proof.

Backout must first disable **new** sharing admission/qualification publication
and preserve existing valid shared rows. Reverting to an API that rejects newly
occupied targets is possible only after checking existing-shared metadata/status
compatibility. Do not blindly recreate a unique index or roll back a database
contract still used by deployed API code. Database additive-object rollback must
be coordinated after consumers stop; it must not delete brand rows or change
legacy uniqueness state. No production SQL, migrations, flags, bindings,
deployments, merges or ticket closure were performed by this work.

## MysticatBot correction and recovery contract

The review on API head `c06526768b15fecf10a2af0deee43fa9fbc7bc1f` was triaged
with author approval. Main reconciliation `38becc8a` preserves keyed pending
creates and bound idempotent replays while using the same canonical identity
for admission, vendor work and final persistence.

Capability correction `fb50f14d` distinguishes missing functions (PGRST202 or
SQLSTATE 42883) and an RPC-incapable client from transient outages. Both public
error families preserve explicit false retryability on a missing-capability 503.
All ten stable domain machine messages are exercised through the real HTTP
transport. SQLSTATE alone cannot distinguish the several PT409 domain errors.
Unexpected constraint diagnostics stay internal; known legacy
`brands_base_site_unique` denials may still use `siteUrlTaken` as a defensive
old-schema compatibility response. That is not the qualified-sharing policy,
a fallback write, or evidence that a schema/image is compatible.

Recovery correction `2013d786` admits controlled restoration with the actual
deleted row ID/version, rather than a throwaway create identity. Create recovery
reports the effective saved anchor, not a different requested URL. A null final
write after Semrush propagation reports typed unavailability,
`primarySiteUpdateIncomplete: true` and scoped recovery, not a bare not-found response.
The `[llmo-8301] primary-site binding persistence unverified` event includes
operation, organization, canonical brand, effective site, workspace and safe
reason code. Creation recovery distinguishes created from adopted workspaces.
It does not assert that an unverified workspace is orphaned or safe to delete.

After live market work, admission 503s preserve `code`, boolean `retryable` and
`provisioningPending` alongside the market results. Pending brands remain
pending/502 and already-active brands retain active/207; neither partial result
is promoted to successful activation. The envelope describes pending binding
persistence, not a queued job. No primary-binding reconciliation job is added.
An authorized client/operator must inspect authoritative state and reconcile
the same scoped brand/site with the current version. A recovery action token
is not proof that a corresponding UI action or automated retry exists.
Reconciliation ownership/schedule and the activation latency budget remain
explicit operational decisions, not invented assignments or measurements.

That correction retained exact CAS without yet fixing replica-lagged snapshots.
The approved October follow-up below adds writer-bound contexts and regression
proof. NULL remains create-only; it is never a workaround for an existing row's
stale version or an unavailable writer.

There is no API switch bypassing admission. Disabling new sharing/publication
does not restore unshared writes when RPC capability itself is broken.
Full API backout remains conditional on existing-shared-row compatibility and
consumer coordination; do not remove a live database contract or recreate
uniqueness as a shortcut.

The organization sharing flag disables **new sharing**, not the API's general
RPC dependency. There is no global API kill switch. A full API backout requires
a separately authorized, compatible API redeploy, preserving defensive database
RPCs/data and fail-closed admission until all dependent consumers are coordinated.

The integration suite now requires all four owned fixture inputs:
`BINDING_SQL`, `BINDING_POSTGREST_URL`, `BINDING_WRITER_JWT`, and `BINDING_PYTHON`.
Direct invocation without them fails explicitly instead of reporting a green
run with every case skipped. Use the existing `run.py` command above; it creates
separately owned disposable containers and forbids focused or pending tests.
Ordinary `npm test` still excludes `test/it/**`. Automatic application-CI
adoption and the successor image pin remain the LLMO-8352 release dependency.

Fresh correction evidence before this documentation batch: 2,214 focused
capability/error cases; 2,175 recovery/market cases; both type tiers; and 34 real
controller/PostgREST/PostgreSQL cases, including unshared restoration and
occupied-target rejection with the sibling unchanged. The SQL seam used the
unchanged companion migration hash recorded above. These are local Levels 1/2,
not production SQL, deployed capability, full-schema `plpgsql_check`, contention
qualification, outer-deadline proof, human approval, or live acceptance.

## Approved October 27 follow-up: source preparation and compatibility hold

The approved source follow-up is linked to
[API PR 241](https://github.com/Adobe-AEM-Sites/spacecat-api-service/pull/241#issuecomment-6444498630).
Main `a2868ad2` introduces asynchronous workspace provisioning. Merge resolution
retains its sentinel, audience-header, provisioning-pause and attempt-recovery
paths alongside the transactional primary-binding guards.
The verified reconciliation is committed as `d3b85741`. The subsequent latest-main
integration uses `8e282697b99bb4ec6818a03d556a9edf4d4b1d0f`, including
the requested `4cde6db8` ancestor, followed by fresh source and owned-runtime gates.

Prepared request-boundary changes reuse the existing writer factory for brand
create/upsert/restoration, update, status/activation, onboarding brand upsert and
synchronous Serenity binding snapshots. `createWriterDataAccess` constructs
genuinely writer-bound model collections; replacing only a service client would
leave model reads on the replica. Serenity authorization, identity, rollout,
workspace resolution and complete-onboarding reads use that context at binding
write boundaries, bypassing reader caches. Provisioning and chained activation
workers also use writer-bound models and snapshots, including both repair claim
checks. Brand-create rollout decisions explicitly reuse the boundary writer and
bypass the flag cache, failing closed rather than silently selecting flat mode
when the writer policy read fails. They retain exact CAS and never retry
against the replica after writer failure. Four controller/storage seam regressions
first failed with replica routing (including an authoritative row missing from
the replica); fresh writer snapshots succeed while explicit stale versions and
real concurrent changes remain rejected.

Workspace-pointer persistence now distinguishes authoritative absence
(`brand_not_found`, 404) from unavailable snapshots (sanitized, retryable 503).
Snapshot diagnostic events identify the workspace-binding read, not an RPC
failure. Known legacy primary-site, workspace-unique and active-site constraints
retain their established deterministic outcomes; unknown diagnostics remain
internal. After live markets, known admission 404/409/503 codes and boolean
retryability survive in the existing partial-result families, without claiming
successful activation. A required binding with no RPC client fails before vendor
mutation or a direct model save.

The user authorized the companion extension tracked by
[data-service issue 109](https://github.com/Adobe-AEM-Sites/mysticat-data-service/issues/109).
Companion source commit `04904b759af79a6051100321848a418ddbfa63e7` includes
`provision_ready`, `provision_disconnect` and `provision_stage` to the existing write RPC.
Its admission migration SHA256 is
`ba7e79c1c886ee17692a89fa4037530c6b8bb20a6678adbd6db213cb8a726f4c`;
this is local source evidence, not a released image or deployed capability.

The owned API SQL/HTTP seam was rerun against these reconciled companion bytes:
43 passing. The parent reports 424 companion SQL/HTTP, legacy and rollback tests
and `make lint` passing.

Independent review's important deterministic-validation finding is addressed:
SQLSTATE `22023` retains the sanitized admission-unavailable 503 response but is
non-retryable. Provider messages and SQLSTATE remain internal; missing-capability
and transient failure behavior are unchanged. The review's pre-existing delete
reader path and unused status-operation observations remain out of scope.
Six transport regressions failed before the fix and pass afterward; two transient
controls also pass. The follow-up affected transport/storage/orchestration and
OpenAPI batch has 977 passing; the fresh full suite has 29,100 passing.
Lint, both type-check tiers, documentation lint and the 41-case owned SQL/HTTP
rerun all pass after the production change.

Ready promotion sends exactly the canonical workspace pointer, provisioning
status `ready`, and null start time, candidate and error. Disconnect sends
exactly null canonical pointer and candidate. The API validates the current
organization, attempt, pending provisioning state, lifecycle, candidate and
pointer against an authoritative version; the SQL transaction uses exact CAS
and validates the transition. Ready also retains main's current-parent pre-read
and duplicate-name checks. That separate parent read is not an atomic SQL
parent fence. Attempt/job/replacement identifiers remain unchanged.

The worker now passes its pre-vendor admission's exact qualification revision
through ready promotion into the atomic RPC. A newer valid manifest published
between that admission and final persistence is rejected, not silently adopted.
Every hop revalidates current authorization/qualification, supplying the original
revision carried in requeue metadata; this is not an authorization cache.
Transient admission failures get at most three in-hop attempts using the
existing 250/750 ms backoff. Pre-vendor rejection or exhausted transient admission
fails closed before any vendor allocation, poll, disconnect, or candidate
cleanup, and records the failed attempt best-effort. If writer construction
itself fails, the worker reports that it cannot record failed state rather than
falling back to the reader or claiming persistence succeeded.
Cleanup suppression applies to **all pre-vendor admission failures**: terminal
404/409 denials, missing-capability 503s, and exhausted transient 503s. The
ownership guard proves only that a candidate is unbound and owned; it does not
restore qualification or authorization denied by admission. Failed-state
recording retains the candidate ID for diagnosis. An explicit operator Retry
can mint a new attempt carrying that prior candidate; only after renewed
admission succeeds may the existing stale-candidate CAS and fresh ownership
guard drain it. Until that authorized retry succeeds, retain an explicit
**manual-reconciliation hold** on candidate cleanup. This is not permission to
delete vendor workspaces or bypass admission, and is not a claim that every
failed candidate remains orphaned forever.

Post-vendor `provision_ready` SQL refusal follows a different, existing policy:
the worker attempts cleanup of its unbound candidate under the ownership guards,
records failure best-effort, and rethrows the original typed error. It does not
emit `ProvisioningCandidateHeld` or automatically requeue that candidate. Cleanup
can itself fail or be refused by its guards; it is not permission to clear a
canonical pointer or delete another owner's workspace. Changing ready-stage 503
to retain/requeue requires the separate service/data-owner recovery decision.

## PR 241 admission-hardening follow-up

The admitted version is authoritative, including explicit NULL (create-only).
Neither ordinary writer may adopt a later snapshot in its place. A later by-name
row or an update with create-only admission fails `409 brand_stale_write` without
mutation; absent admission retains the existing snapshot behavior.

Ordinary RPC metadata uses the companion validator's thirteen-field allowlist:
`name`, `origin`, `description`, `vertical`, `regions`, `earned_sources`, `social`,
`created_by`, `semrush_sub_workspace_id`, `brand_context`, `brand_context_status`,
`mention_sentiment_guidance`, `business_goals`. Omitted fields, explicit NULL,
defaults and creation-only provenance retain their prior semantics. Provisioning
ready/disconnect transitions retain separate narrow contracts. Companion
`55fe224b` rechecks the site/organization relationship under the row lock;
binding or unknown keys in `p_metadata` are rejected with SQLSTATE `22023`,
not ignored. No backend contract or direct-write fallback is added here.

Loopback writer routing is permitted only for explicit `local`/`test` contexts,
never deployed `dev`/`stage`/`prod`, missing or unknown environments. Canonical
`data-svc.internal` routing and the balanced-to-writer rewrite are unchanged.
Site-organization lookup failures are sanitized typed admission-unavailable
503s, with scoped internal diagnostics; missing/foreign ownership remains 409.
Missing explicit SpaceCat organization scope is a caller-contract 500 before
market writer capability checks; IMS organization aliases are not binding scope.

Transient admission failures have a three-attempt policy with 250/750 ms backoff,
independent of chained-job enqueue policy. Every retry pins the same revision and
rechecks authorization. `shared_site_qualification_unavailable` is an expected
rollout gap: log it at warn and stop the hop without retrying the same pin.
Its public 503/retryable contract remains unchanged for a later explicit retry.
A qualification gap records terminal Reason `qualification-unavailable`, not
`unexpected-error`, in either stage. The attempt is recorded failed best-effort:
there is no automatic requeue after this gap. An authorized publisher/operator
must correct or publish qualification and explicitly Retry to mint a new attempt.
Pre-vendor, any existing candidate is retained; post-vendor, the guarded cleanup
policy above applies. Public retryability does not mean missing publication can
self-heal or authorize an indefinitely repeating client loop.
A superseded or revoked revision cannot self-heal from the same input; no retry
refreshes its pin or authorization silently. Exhaustion retains the candidate;
it does not permit automatic cleanup.

Typed 4xx admission denials, including a final ready RPC refusal, record
`admission-refused`. Genuine infrastructure 503s and unclassified exceptions
retain `unexpected-error`. Each path retains one terminal counter and the
original error/status; alert consumers must include the new bounded
`qualification-unavailable` Reason before rollout.

`ProvisioningCandidateHeld` counts a later-hop candidate retained after
typed pre-vendor admission refusal in `Mysticat/SerenityProvisioning`. Only the existing
`Environment` dimension is emitted, never brand/org/workspace/attempt identifiers.
It supplements, not duplicates, the single existing terminal-failure counter.
No-held-candidate refusals do not emit it. No alarm threshold or new owner is
assigned by this source patch.
An unclassified admission exception retains the candidate without this metric;
a warning records its brand, attempt and candidate workspace IDs plus a bounded
error class/name (or the non-Error value's type), not raw messages, stacks or causes.

Retained denied candidates and `primarySiteUpdateIncomplete` require manual
service-owner reconciliation of authoritative scoped state. A newly admitted
explicit retry may drain a retained candidate through the existing CAS and fresh
ownership guards; no sweeper, ownership-only deletion or automatic reconciliation
is introduced. No production conflict rates are known or claimed.

**Lookup error/alert migration:** `assertSiteBelongsToOrg` is also used for
ordinary new-anchor upserts, not only shared admission. Backend lookup failures
now return retryable `503 shared_site_admission_unavailable`, replacing the
previous 500; their log prefix moves from `[llmo-8295]` to `[llmo-8301]`.
Alert consumers must account for both changes before rollout. Missing or
foreign sites remain `409 brand_site_org_mismatch`. Admission diagnostics retain
scope IDs and classified codes, not upstream messages, hints, details or raw
error causes that can contain row values.

The ordinary IT stack now pins published v5.184.0. That released image
includes the companion admission migration, byte-identical to the owned fixture.
The owned runner requires the exact clean v5.184.0 Git root/HEAD, rejecting tracked
changes, untracked or ignored artifacts, and checks migration bytes before loading
database fixtures or starting containers. The immutable commit also pins `schema.sql` and all
imported fixture source, rather than trusting an admission-only PR worktree.
The sites/brands suites replace retired unconditional `siteUrlTaken` expectations
with rollout/qualification outcomes and exercise qualified HTTP acceptance plus
revoked/superseded pin refusal against the real full schema. Qualification
fixtures use `test`, matching the synthetic server, not a deployed environment.
Local version-verified rebuilt vendor mocks are not hosted registry/CI proof.
The release-image digest and local commands/results are attached to the PR.
Human API/schema approval, hosted qualification and deployed rollout/backout
evidence remain required; no merge or deployment follows from local proof.
The regression fails before the pin is propagated and passes afterward against
real SQL/HTTP, alongside the focused worker transport regression.
After the pin fix, 294 affected worker/storage/transport tests and the fresh
29,101-test full suite pass; the real SQL/HTTP suite has 43 passing.

**New shared-create enrollment hold:** the initial 202 only stages a pending,
pointerless brand and queues provisioning; it does not mean ready. That insert
changes the exact live owner census. The owners-only manifest that admitted
staging cannot also qualify the newly enrolled candidate. The worker fails
before vendor allocation and records the attempt failed rather than infinitely
self-requeueing on this stale census. A separate authorized publisher must
review the staged candidate's classic-workload evidence and approvals, publish
a new candidate-inclusive revision, and then the operator must explicitly retry
to mint a new attempt. The API does not publish qualifications, manufacture
approvals, exclude the candidate from census, or relax qualification/CAS checks.
The owned controller-to-worker lifecycle test proves 202 staging, pre-vendor
failure, fixture-only reviewed publication, explicit retry, then atomic ready.

No guard-then-direct pointer PATCH or two-phase promotion is used. Known stale
RPC versions preserve main's stand-down outcomes (`superseded`/false), rather
than failing a competing live attempt. Other admission failures retain their
typed failure contracts. Workers preflight admission before vendor mutation,
and final ready promotion evaluates current SQL qualification.

**Async staging contract verified.** Main's bare
create intentionally persists a new brand as `pending`, with its selected
primary site and no workspace pointer, before minting the provisioning attempt.
That sentinel alone enables `provision_stage` for a pending/no-pointer result
and a genuinely new or already-pending identity. It uses the ordinary metadata
allowlist, current organization/site/rollout/qualification admission and exact
CAS; NULL remains insert-only. It neither writes attempt/job fields nor allows
active demotion or deleted-row restoration. Existing active/no-pointer brands
retain active status through an ordinary exact-version update before main's
later claim. Ordinary pointerless shared creates still reject.
The owned SQL/HTTP suite covers these positive and negative transitions.
No pointer is fabricated, anchor dropped, or synchronous fallback introduced.
The release/deployment hold remains in force; no SQL change is made in this API worktree.

F08 does not require blanket environment rejection. At companion
[PR 66 head `20444db6`](https://github.com/Adobe-AEM-Sites/mysticat-data-service/pull/66),
`db/migrations/20261020160000_brand_primary_binding_admission.sql:217-229`
returns for first-owner or unchanged binding before qualification;
lines 240-245 reject missing/blank `p_environment` for new sharing with
`PT503 shared_site_qualification_unavailable` after the rollout gate. NULL
therefore cannot admit a new shared cohort. The PR remains open; published
v5.178.0 is not proof of successor RPC capability. No speculative release pin,
ordinary-integration assertion replacement, deployment or data change is made.

The deployment restriction also remains concrete:
`.github/workflows/ci.yaml:12-16,42-53` describes automatic feature-branch
push deployment to DEV. Source-only approval does not authorize that deployment;
the existing `[skip ci]` hold must not be removed without a verified nondeploying
CI path or separate deployment authorization.

Prepared-source validation (not release acceptance; detailed outputs are retained
in the session's `source-*.log` artifacts):

- `npm run test:files -- test/controllers/brands.test.js
  test/controllers/serenity.test.js
  test/controllers/llmo/llmo-onboarding.test.js
  test/support/brands-storage.test.js test/support/brands-storage-provisioning.test.js
  test/support/data-access.test.js
  test/support/serenity/{serenity-active,workspace-resolver,start-provisioning,start-provisioning-repair}.test.js
  test/support/serenity/handlers/markets-subworkspace.test.js
  test/support/serenity/handlers/activate-markets-orchestration.test.js
  test/support/serenity/handlers/{provision-workspace-job*,chained-market-jobs,p2-fixes-queue-url}.test.js
  test/openapi-contract/*.test.js`: 3,044 passing.
- Fresh `npm test` after latest-main integration and review fixes: 29,101 passing, exit 0.
- `npm run lint`, `npm run type-check` (base and strict),
  `npm run docs:lint`, and `git diff --check`: exit 0. Documentation validation
  retains 255 warnings; lint retains existing `eslint-env` migration warnings.
- Red evidence includes replica-snapshot controller failures and onboarding writer
  acquisition falsely reporting success before the failure-outcome fix. Detailed
  local command output also records red-to-green ready/disconnect RPC and
  competing-attempt regressions.
- The equipped SQL/HTTP runner now uses the companion worktree's existing
  `.venv/bin/python`, with `MYSTICAT_BINDING_DB_WORKTREE` pointing to that
  isolated worktree. It exercises real worker promotion, disconnect, concurrent
  version rejection and controller transactions. The initial new-shared staging
  regression failed with 409 instead of 202 before dispatching the authorized
  `provision_stage` operation. The equipped run now has 43 passing, including
  unshared staging, existing pending upsert, preserved active status and ordinary
  pointerless shared-create rejection.
  The runner prints the actual migration hash. No shared-host compose or
  unrequested database infrastructure was used.

Latest-main incorporation and fresh source/owned-runtime gates are complete.
These local source and
disposable-runtime results do not authorize deployment, certify a published
database image, or satisfy rollout monitoring/backout confirmation.
