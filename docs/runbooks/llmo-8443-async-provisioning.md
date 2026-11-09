# Runbook: Async Semrush Sub-Workspace Provisioning (LLMO-7352 / LLMO-8443)

**Scope:** the `serenity-provision-workspace` worker
(`src/support/serenity/handlers/provision-workspace-job.js`) and the brand-row state it
drives (`brands.semrush_provisioning_*`). For the earlier Slack `/onboard-llmo` hand-off that
creates `pending` brands, see [llmo-7369-pending-provisioning.md](./llmo-7369-pending-provisioning.md).

Everything below was read from the code at the time of writing. Items that could not be verified
from this repository are marked **UNVERIFIED**.

---

## How it works

One worker invocation ("hop") does at most one create-or-adopt call and one status poll. It never
sleeps in-Lambda. A not-yet-ready workspace makes it enqueue a brand-new job with a delay, carrying
the candidate workspace id forward in the job metadata. Every write to the brand row is an
attempt-id-scoped compare-and-set, so a stale hop can never overwrite a newer one.

| Value | Setting | Source |
|---|---|---|
| Backoff ladder (delay before the next hop) | 5s, 10s, 20s, 40s, 80s (`5 * 2^depth`) | `computeProvisioningBackoffSeconds` |
| Requeue depth cap | `MAX_PROVISION_REQUEUE_DEPTH = 5`. Hops run at depth 0..5; the hop at depth 5 that still sees "not ready" fails the attempt (`REQUEUE_EXHAUSTED_MESSAGE`). Total wait across the ladder is 155s. | `provision-workspace-job.js` |
| SQS delay ceiling | 900s (the ladder never reaches it) | `SQS_MAX_DELAY_SECONDS` |
| Retryable status-poll errors | HTTP 429/500/502/503/504 and errors with no status are treated as "not ready" and consume a hop. Other statuses fail the attempt. | `RETRYABLE_TRANSPORT_STATUSES` |
| Self-requeue enqueue retries | 3 tries, 250ms then 750ms apart | `CHAINED_JOB_ENQUEUE_ATTEMPTS` |
| Staleness threshold for `pending` | 600s (10 min), measured from `semrush_provisioning_started_at` (falls back to `updated_at` only if the column is NULL) | `PROVISIONING_STALE_THRESHOLD_MS` |
| Job lease TTL | 930s default | `DEFAULT_LEASE_TTL_MS` (`job-lease.js`) |
| Cancel retries (deactivate/delete) | 3 tries, 100ms then 500ms apart | `CANCEL_PROVISIONING_ATTEMPTS` |
| Chained-job guard unreadable-state cap | 5 consecutive unreadable reads, then terminal failure | `MAX_GUARD_READ_FAILURES` |

The lease comment in `job-lease.js` states `visibility 960s > lease 930s > worker 900s`. Those
infrastructure values are asserted by a comment citing spacecat-infrastructure#780; they are
**UNVERIFIED** here.

A legitimate attempt is `pending` for roughly 2.5 minutes at most, so 10 minutes only reclaims a row
whose own failure recording also failed, or a crash-looped message.

There is **no scheduled sweep**. A stale `pending` row is reconciled lazily: the next request that
starts a provisioning attempt for the brand (`guardAgainstConcurrentProvisioning`) reads the row,
finds it older than 600s, records it `failed`, and then proceeds. Until such a request arrives the row
stays `pending`; a request inside the 600s window gets `409 semrushProvisioningInProgress`.

---

## What each `superseded` reason means

A worker that stands down returns `{ provisioningStatus: 'superseded', reason }`. The `reason` is
stored in the job result and is the `Reason` dimension of the `ProvisioningSuperseded` metric.
`superseded` is not an error: the row already belongs to something else, and the worker leaves it
alone (it empties only a workspace it created itself and only after confirming nothing binds it).

| `reason` | Meaning | Action |
|---|---|---|
| `attempt-no-longer-current` | The brand's current attempt id differs from this job's, or the brand is gone. A Retry or a new attempt won. | None. Look at the brand's current attempt. |
| `attempt-cancelled-or-failed` | This attempt's row is already `failed`. Usually a deactivate/delete cancelled it, or it was failed by stale reconcile. | None, unless the user did not cancel anything: then find who failed it. |
| `redelivery` | This attempt already finished `ready`; this is an at-least-once SQS redelivery. The live workspace is left untouched. | None. |
| `candidate-persist-lost-existing-pointer` | Fast path (brand already has a canonical workspace): recording it as the candidate lost the compare-and-set. | None; check for a concurrent attempt. |
| `candidate-persist-lost-pre-poll` | Create-or-adopt succeeded but recording the candidate lost the compare-and-set (superseded, or a concurrent delivery of the same hop won). A freshly created candidate is emptied if nothing binds it. | None. A burst may mean duplicate delivery. |
| `workspace-id-conflict` | Another attempt already claimed the same workspace id (unique constraint). | Check whether two brands adopted one workspace. |
| `cas-lost-ready-promotion` | The workspace became ready but a newer attempt took the brand before promotion. | None. |
| `dead-pointer-not-cleared` | The canonical workspace was a failed shell being replaced, but the pointer-clear compare-and-set matched no row. | None; check the pointer if it recurs. |
| `candidate-persist-lost-replacement` | Recording the replacement child as the candidate lost the compare-and-set. | None; check for a concurrent attempt. |
| `organization-mismatch` | A chained market job's brand belongs to a different organization than the job's `orgId` (or the job carries none). | None unless it recurs: a mismatched enqueue is a bug. |
| `terminal-failure-not-recorded` | The workspace settled to a terminal failure but recording `failed` lost the compare-and-set, so a newer attempt owns the row. No failure metric is emitted. | None. |

The first five candidate/pointer reasons (`candidate-persist-lost-existing-pointer`,
`candidate-persist-lost-pre-poll`, `workspace-id-conflict`, `dead-pointer-not-cleared`,
`candidate-persist-lost-replacement`) are stand-downs only when the attempt-scoped failure write
also misses, meaning a newer attempt owns the row. When the attempt is still ours the worker
records `failed` instead (message `ATTEMPT_STALLED_MESSAGE`) and counts it under
`ProvisioningTerminalFailure` with the same reason, so the brand is never left `pending`.

Non-superseded failures use the sanitized `semrush_provisioning_error` messages in the worker
(terminal failure, requeue exhausted, pointer refused, unexpected error). An `admission-refused`
promotion records `failed` itself and the worker logs a warning.

---

## Finding a stuck `pending` brand

A brand is stuck when `semrush_provisioning_status = 'pending'` and its attempt is older than the
threshold. Read-only query:

```sql
SELECT id, name, organization_id, status,
       semrush_provisioning_status,
       semrush_provisioning_attempt_id,
       semrush_provisioning_job_id,
       semrush_provisioning_started_at,
       semrush_provisioning_candidate_workspace_id,
       semrush_sub_workspace_id,
       semrush_provisioning_error,
       now() - semrush_provisioning_started_at AS age
FROM brands
WHERE semrush_provisioning_status = 'pending'
  AND semrush_provisioning_started_at < now() - interval '10 minutes'
ORDER BY semrush_provisioning_started_at;
```

Then check the job named by `semrush_provisioning_job_id` in `async_jobs` (status and result). The
worker keeps this id pointing at the current hop's job. A `FAILED` job whose brand is still `pending`
means the failure recording also failed.

---

## Recovering a stuck `pending` brand

1. **Inspect `semrush_provisioning_candidate_workspace_id` first.** It names a Semrush sub-workspace
   that may be live and may be bound to another brand (an adopted workspace) or may hold projects.
   Record it. Do **not** set it to NULL and do **not** delete the workspace by hand. The next attempt's
   first hop drains the previous candidate itself, and only after an ownership check confirms nothing
   else binds it. Clearing the column removes that handle and can leak the workspace.
2. Back-date the start time past the threshold, scoped to the exact attempt you inspected:

   ```sql
   UPDATE brands
   SET semrush_provisioning_started_at = now() - interval '11 minutes'
   WHERE id = '<brand-id>'
     AND semrush_provisioning_status = 'pending'
     AND semrush_provisioning_attempt_id = '<attempt-id>';
   ```

3. Trigger the next provisioning request for the brand (the user's Retry, or the activate call).
   The guard reconciles the stale attempt to `failed` and a new attempt starts with a fresh depth
   budget. Confirm `semrush_provisioning_status` moves to `ready` (or `pending` with a new attempt id).
4. If the brand keeps ending `pending`, stop and investigate the metrics and logs below rather than
   repeating the update.

---

## Repairing a `failed` brand with a bound pointer (on-request)

A brand whose `semrush_sub_workspace_id` is set and `semrush_provisioning_status = 'failed'` is
repaired by the next provisioning request (activate, or a sub-workspace-only brand create/upsert).
`failed` is also written by failures that KEEP a healthy, populated pointer (requeue exhaustion on
an Add Market, the generic catch-all, `invalid subscription`), so the request never detaches
anything itself; the worker decides, with its own dead-pointer safeguards:

1. The request re-checks the pointer is exactly the failed one (409
   `semrushProvisioningRepairConflict` otherwise), mints a normal attempt and enqueues the first
   hop with `repairPointerId` = that exact workspace id. Nothing is detached at request time.
2. The worker polls the pointer. Healthy upstream: it is promoted in place (no replacement). A
   terminally failed replaceable shell that is CONFIRMED EMPTY (project listing readable and
   zero projects): the abandon spends the operation's one replacement (the failed child counts as
   the failed initial attempt) and exactly one new child is created.
3. Fail closed, pointer left bound, attempt `failed`, no replacement, brand status unchanged:
   the pointer holds projects, is not a replaceable shell, or its listing is unreadable
   (`semrush_provisioning_error` = `REPAIR_REFUSED_MESSAGE`); or the pointer moved/was cleared
   before the worker ran (`REPAIR_POINTER_CHANGED_MESSAGE`, metric reason `repair-pointer-changed`).
4. If the replacement then fails, the attempt ends `failed` with the pointer NULL and the brand is
   DEMOTED from `active` to `pending` (see below).

**Visibility demotion.** `brands.status` `active` with a NULL pointer disappears from dashboards
that filter on sub-workspace + active brands. When a worker terminal failure (or the stale-attempt
reconcile) leaves the pointer NULL on an `active` brand, `promoteProvisioningFailed(...,
demoteIfUnbound: true)` follows its failed write with a second CAS (same attempt id, provisioning
`failed`, status `active`, pointer NULL) setting `status = 'pending'`, so the brand stays visible
and actionable. It never fires while a pointer is bound (a healthy pointer kept on an Add-Market
failure), never touches an already `pending` brand, and a superseded attempt cannot demote. Clients
(elmo) must treat a repaired brand that ends `pending` + `failed` as "retry available".

A user Retry keeps its fresh budget. The pause switch still answers 503 before any write.

---

## Metrics

Emitted as CloudWatch EMF from the worker and its pre-dispatch runner and, for `ProvisioningRequestRefused`, from the request path; namespace `Mysticat/SerenityProvisioning`, all `Count`,
dimension `Environment` plus the listed one. Dimensions are fixed vocabularies; brand, organization,
attempt and workspace ids appear only in log fields.

| Metric | Dimension | Meaning |
|---|---|---|
| `ProvisioningTerminalFailure` | `Reason`: `workspace-terminal`, `admission-refused`, `qualification-unavailable`, `pre-dispatch-reauth`, `pointer-refused`, `requeue-exhausted`, `repair-pointer-changed`, `unexpected-error`, `candidate-persist-lost-existing-pointer`, `candidate-persist-lost-pre-poll`, `workspace-id-conflict`, `dead-pointer-not-cleared`, `candidate-persist-lost-replacement` | An attempt failed or the outer catch attempted its guarded failure write; the counter alone does not prove that write won its CAS, except `pre-dispatch-reauth`, emitted only after a successful guarded write. Stand-down paths: a stand-down whose failure write misses (a newer attempt owns the row) is not counted. |
| `ProvisioningRequeueExhausted` | none | The attempt reached `MAX_PROVISION_REQUEUE_DEPTH` without settling (also counted above as `requeue-exhausted`). |
| `ProvisioningCleanupFailed` | `Phase` (the cleanup phase literal) | Emptying a sub-workspace failed and was swallowed (`emptyWorkspaceBestEffort`). A shell may be leaking. The log line is `serenity: failed to empty sub-workspace`. |
| `ProvisioningGuardUnreadable` | none | A chained job gave up after 5 unreadable brand-state reads (`brand_state_unreadable`). |
| `ProvisioningSuperseded` | `Reason`: the table above | A worker stood down. |
| `ProvisioningReplacement` | none | The worker replaced a dead sub-workspace pointer with a fresh candidate (a budgeted replacement attempt). |
| `ProvisioningCandidateHeld` | none | A typed pre-vendor admission failure retained an existing later-hop candidate without cleanup. Unclassified throws also retain the candidate but log `provision-workspace-job: unclassified admission error; candidate retained`, not this counter. There is no automatic requeue or cleanup permission implied by this metric. |
| `ProvisioningRequestRefused` | `Reason`: `paused`, `replay-not-ready`, `missing-audience-header`, `live-attempt`, `repair-conflict-pre-check`, `repair-conflict-post-mint` | EMITTED FROM THE REQUEST PATH, not the worker: a provisioning request was refused before it started an attempt. |

Before successful promotion, and when the writer is available, the outer catch attempts the guarded
failure write and counts `qualification-unavailable` for `shared_site_qualification_unavailable`,
`admission-refused` for other typed admission errors with a 4xx status, and `unexpected-error` for all
other errors (including infrastructure 503s). It rethrows the original error so the async job goes
`FAILED`; the counter does not prove the failure write's CAS succeeded. A qualification gap needs
authorized qualification publication/correction followed by an explicit Retry, not repeated hops
against the same missing qualification. A chained-job enqueue failure after a successful promotion
is not a provisioning failure and is not counted.

`pre-dispatch-reauth` comes from the job runner before worker dispatch, only after its guarded
failure write succeeds. It does not imply the provisioning worker ran.

### Alarms

Document only: the alarm definitions live in the infrastructure repository, which is not in this
repository, so none were created or verified. Suggested names:

| Alarm | Metric | Intent |
|---|---|---|
| `serenity-provisioning-terminal-failure` | `ProvisioningTerminalFailure` | Any sustained failures; split by `Reason` for triage. |
| `serenity-provisioning-requeue-exhausted` | `ProvisioningRequeueExhausted` | Semrush is not settling workspaces in time. |
| `serenity-provisioning-cleanup-failed` | `ProvisioningCleanupFailed` | A workspace shell may be orphaned and consuming allocation. |
| `serenity-provisioning-candidate-held` | `ProvisioningCandidateHeld` | Proposed alert on any held-candidate event; dashboard by `Environment` alongside terminal failures. Investigate retained Semrush allocations rather than waiting for an explicit Retry. |
| `serenity-provisioning-guard-unreadable` | `ProvisioningGuardUnreadable` | A chained job failed because brand state could not be read. |
| `serenity-provisioning-superseded-volume` | `ProvisioningSuperseded` | A spike in `workspace-id-conflict` or `candidate-persist-lost-pre-poll` suggests duplicate delivery or racing attempts. `redelivery` and `attempt-no-longer-current` are expected at low volume. |

`ProvisioningCandidateHeld` counts hold events, not the current backlog or its age. Its proposed
alarm/dashboard must also surface the unclassified-admission warning above, which emits no held
counter. Reconcile the logged brand/attempt/candidate identities against current authoritative
state before any recovery or cleanup; the event alone grants neither permission. No automatic
drainer or reconciliation owner/cadence is established here. Assign that ownership and cadence,
and verify the infrastructure alarm/dashboard, before rollout; the open decisions are tracked in
[Adobe-AEM-Sites/spacecat-api-service#327](https://github.com/Adobe-AEM-Sites/spacecat-api-service/issues/327).

Search for `[serenity-job-runner]` to isolate the pre-dispatch path. Two additional alertable log
lines have no `ProvisioningTerminalFailure` counter:

- `[serenity-job-runner] cannot record provisioning failure: attempt identifiers missing`
- `[serenity-job-runner] failed to record provisioning failure on the brand row`

These indicate the runner could not record the scoped brand failure, not a successful
`pre-dispatch-reauth` write. Correlate the logged job and available attempt/brand identifiers with
authoritative state before recovery; a terminal job alone does not prove the brand left `pending`.
Counter splitting and the expected-customer-reauth versus IMS paging policy remain owner decisions
tracked in issue 327; no threshold or deployed log alarm is established here.

The log token `SEMRUSH_PROVISIONING_CANCEL_FAILED` (emitted by `cancelProvisioningAttemptWithRetry` in
`brands-storage.js` when all 3 cancel tries fail) is an additional alertable signal. It still embeds the
brand id in the message text and has no metric.

## Pausing async provisioning (`SERENITY_ASYNC_PROVISIONING_PAUSED`)

Set `SERENITY_ASYNC_PROVISIONING_PAUSED` to `true` or `1` in the API service environment to pause
every async provisioning entry point: bare brand create, pending-to-active activation, bare
reactivation of an active brand with no workspace, and `completeOnboarding`. A paused request
that passes validation (malformed requests still get their 400) answers `503` with the stable
error code `semrushProvisioningPaused` and `Retry-After: 300`, before any database write: no
pending brand row is created, no provisioning attempt is started and nothing is enqueued. The
switch never falls back to the old synchronous or skip-mode path. Requests for a brand that
already has a workspace, and jobs already enqueued, are not affected. Unset the variable (or set
it to anything else) to resume; callers retry on their own after `Retry-After`.

An `Idempotency-Key` replay of a brand-create whose attempt is still `pending` is read-only, so
the switch does not refuse it: it returns 202 with the brand's CURRENT in-flight provisioning job
(which may belong to a later operation such as an activate or a Retry), or 503
`provisioning_job_not_ready`, `Retry-After: 2`, in the brief window before the first-hop job id
is persisted. The 503 applies only while the attempt is fresh; a stale job-less attempt (crashed)
falls through to the normal create path and is reclaimed. A replay never starts an attempt
itself and never changes the replacement budget. A create that will be refused (400 missing
`x-promise-audience: semrush`, 409 live attempt, 503 pause) is refused before any write.

The name says `ASYNC` on purpose. It pauses only the async path. It is not a general "stop
provisioning" switch, and it does not follow the `SERENITY_*_DISABLED` family: those mean
"feature off", whereas this one answers 503 + `Retry-After: 300`, meaning "come back later".

### Synchronous creates are also paused

`ensureSubworkspace` refuses its create-or-adopt branch with the same `503
semrushProvisioningPaused` while the switch is on. This covers `POST /v2/orgs/{id}/brands` with a
`semrushMarket`, `createMarket`, and market-bearing or bare activation that has to create a
workspace. A brand that already has a bound workspace still settles normally. The in-flight worker
is never paused.

## Backout

There is no flag that returns the async paths to synchronous behaviour. The only code-level
backout is reverting the series.

1. **Stop new load:** set `SERENITY_ASYNC_PROVISIONING_PAUSED=true` and deploy the secret/env
   change to the API service. A cold-started Lambda container picks it up on its next start;
   warm containers keep the old value until they recycle, so expect a short propagation window.
   The value lives in Vault (the same write pattern as `docs/serenity.md`, "Vault writes"):

   ```bash
   export VAULT_ADDR=https://vault-amer.adobe.net
   vault login -method=oidc
   vault kv patch dx_mysticat/prod/api-service SERENITY_ASYNC_PROVISIONING_PAUSED=true
   # read it back (VAULT_ADDR must be exported; the CLI default is 127.0.0.1:8200)
   vault kv get -field=SERENITY_ASYNC_PROVISIONING_PAUSED dx_mysticat/prod/api-service
   ```

   Use `dev` / `stage` in place of `prod` for those environments. To resume, patch the same key
   to `false` (any value other than `true` or `1` resumes).
2. **Verify it engaged:** a bare brand create returns `503 semrushProvisioningPaused` with
   `Retry-After: 300`, and the API logs `provisioning paused` with the entry point. Until every
   container has recycled, some requests will still be accepted.
3. **Drain in-flight attempts before reverting.** The pause does not stop jobs already enqueued;
   they run to completion. Wait until none remain:

   ```sql
   SELECT count(*) FROM brands WHERE semrush_provisioning_status = 'pending';
   ```

   Re-run until it returns `0`, or cancel the stragglers. Deactivating a brand, demoting it to
   `pending`, or deleting it cancels its attempt (the `SEMRUSH_PROVISIONING_CANCEL_FAILED` log token
   means the cancel did not land).

   Do NOT use "Recovering a stuck `pending` brand" during a backout: its step 3 needs the user's
   Retry or an activate call, and the pause (step 1) refuses exactly those with 503, so the count
   would never reach `0`. Recovery makes a brand work; a backout wants the attempt cancelled. For a
   row the request-driven paths cannot reach (including a deleted brand whose post-delete cancel
   failed), cancel it directly, scoped to the exact attempt (take the ids from "Finding a stuck
   `pending` brand"). This is the same write `cancelProvisioningAttempt` makes:

   ```sql
   UPDATE brands
   SET semrush_provisioning_status = 'failed',
       semrush_provisioning_started_at = NULL,
       semrush_provisioning_error = 'Brand was deleted or deactivated while a provisioning attempt was in flight; the attempt was cancelled'
   WHERE id = '<brand-id>'
     AND semrush_provisioning_status = 'pending'
     AND semrush_provisioning_attempt_id = '<attempt-id>';
   ```

   Keep that error text byte-identical to `PROVISIONING_CANCELLED_ERROR` in
   `src/support/brands-storage.js`: elmo matches the whole sentence to show the brand as
   `cancelled`, and any variant renders a false setup failure with a Retry button. As with
   recovery, leave `semrush_provisioning_candidate_workspace_id` untouched.
4. **Revert** the track-2 PR to restore the synchronous skip/provision behaviour, only after step 3
   reports `0`. The migration column is additive and safe to leave in place.

**If you revert with attempts still in flight:** the revert removes the provisioning handler, so
the worker no longer recognises `serenity-provision-workspace` jobs. Each such message is consumed
with the job recorded `FAILED` (`UNKNOWN_JOB_TYPE`, `retryable: false`) and its promise token
invalidated, and nothing retries it. The brand is left `pending` with no sub-workspace pointer
(`semrush_provisioning_status` stays `pending`, and may hold a candidate workspace), and the
revert also removes the staleness reconcile and the demote that would have recovered it. Recovery
is then manual: inspect `semrush_provisioning_candidate_workspace_id`, then repair the brand and
that Semrush workspace by hand. Draining first avoids this.
