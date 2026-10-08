# Scoped prompt type repair

`serenity-retype-repair.mjs` repairs stored branded/non-branded type selections
using Adobe's current region-scoped aliases and the shared classifier. It
preserves exact prompt IDs, text, metadata, and every non-type tag. It neither
calls the general prompt edit API nor creates taxonomy or alters project settings.

## Run

Use an authenticated operator session with Node.js, `git`, `mysticat` and Vault
on PATH, and explicitly
identify the environment, org, brand, workspace, and complete project scope:

```bash
node scripts/serenity-retype-repair.mjs \
  --env prod --org-id <org-uuid> --brand-id <brand-uuid> \
  --workspace-id <workspace-uuid> --project-ids <project-uuid>,<project-uuid>
```

The default is read-only dry-run. The output contains exact inventory and change
counts without prompt text or credentials. Workspace projects must match the
approved project scope, and both type children must already exist.

Production apply requires explicit approval, a confirmed pause on all competing
edits/publications, and clean drafts with no unrelated unpublished changes.
Published prompt reads alone do not establish these conditions. Supply
`--apply --maintenance-confirmed --state-dir <absolute-private-directory>`.
The state directory must be owned by the operator, mode 700, and outside a Git
repository. Add `--control-prompt-id <uuid>` to require an existing branded
prompt to remain an unchanged control.
Repository discovery ignores inherited `GIT_*` overrides and crosses filesystem
boundaries so nested mounts cannot hide a containing repository. Unexpected Git
failures stop the run without printing arbitrary Git diagnostics.

Use a trusted parent path: ancestors must belong to the operator or root and
must not be writable by other users, except for root-owned sticky temporary roots.
Use only one state directory and one repair process per workspace; the directory
lock does not coordinate separate state directories.

Credentials are obtained from Vault and the operator's mysticat session,
exchanged with the SEMRUSH promise pair, and retained only in memory. The script
runs outside API-service's request budget.

## Safeguards and completion

Inventory is read completely twice before planning. Classification replaces only
the type child IDs; category tags named Branded are unrelated. Already-correct
prompts are not written. Empty projects are verified without publication.

Each nonempty repair has a one-prompt canary followed by the remaining changes.
Singleton tag batches avoid assuming an unverified server batch maximum.
Every batch rechecks scope, aliases, project slice, and type taxonomy. Each phase
publishes asynchronously once, confirms the fresh attempt, verifies the entire
Project Engine inventory, and then reconciles all-model Elements exact-text
multisets for all/branded/non-branded. Counts without membership are insufficient.
A fresh classification pass must report zero remaining changes.

The private journal records snapshots and phase/batch intent before mutations.
Checkpoint files and their parent directory are fsynced around atomic replacement.
Temporary checkpoints use unique private filenames. Interrupted temporary files
are evidence containing customer prompt text, not recovery checkpoints; preserve
them for inspection and dispose of them under the same approved retention policy.
Include `repair.json` and interrupted `repair-*.tmp` files in the incident's
close-out retention inventory.
Rerun the same command and state directory only while the maintenance conditions
remain true. Partially staged deterministic batches may be replayed. An
acknowledgement records forensic batch progress, not proof that IDs were applied;
staging resume replays the full phase rather than skipping acknowledged batches.
Timestamped phase transitions are printed to stderr without customer prompt text.
Publication polling has a 660-second phase deadline; Elements reconciliation has
a 120-second deadline per verification. These are limits, not duration estimates.
An Elements timeout resumes from the verified Project Engine phase on rerun.

An acknowledged interrupted publication is polled without another POST. A publication
whose acceptance was not durably recorded stops for operator review rather than
blindly republishing. A failed pre-POST baseline read or a definitive HTTP rejection
other than 408/409 leaves the phase staged and permits a later publication attempt.
An interruption with an explicit unattempted-POST marker also resumes from staged
writes; old journals without that marker do not establish non-acceptance.
An unchanged latest status does not prove that an ambiguous POST was rejected.
HTTP 409 indicates a conflicting publication and remains review-required after
the shared helper's bounded conflict handling, rather than assuming exclusive
maintenance still holds. Checkpoint I/O failures stop the run and expose the local
error code plus any known HTTP rejection; no POST proceeds without persisted intent.

An ambiguous POST, a failed/timed-out accepted publication, or a preservation
mismatch requires an operator to inspect the upstream attempt and published/draft
inventories while maintenance remains in effect. Preserve the journal and stop
automatic recovery; do not edit phase markers, create a replacement journal,
or replay references over a partly published or customer-edited inventory.
Do not delete a checkpoint or restore old references over subsequent customer edits.
After upstream inspection, close out such a journal as incomplete evidence under
the incident's retention policy. Any further repair requires its own reviewed
current-inventory plan and renewed maintenance approval; this CLI has no override
that certifies an ambiguous attempt or rewinds a preservation failure.

After a killed process, `repair.lock` intentionally blocks automatic takeover.
With exclusive access to the state directory, no concurrent repair or recovery
commands, and the same maintenance conditions reconfirmed, run the scoped command
with `--recover-lock --maintenance-confirmed --state-dir <directory>` instead of
`--apply`. Recovery validates ownership and permissions, refuses a live or
unverifiable PID, removes only an abandoned lock, and preserves the checkpoint.
Then rerun apply. A reused PID conservatively blocks recovery; do not bypass the
liveness check. Recovery is separate from applying so that takeover is an explicit
operator decision rather than a hidden retry.

A lost or skipped ID, preservation mismatch, changed aliases, ambiguous taxonomy,
publication failure, Elements lag beyond the polling deadline, or incomplete
Elements output fails the run. Throttling is retried only when Retry-After is
available; otherwise it remains an explicit resumable failure. Do not report a
partial run as repaired.

The journal contains full customer prompt text. Keep it private for incident
review and dispose of it under the applicable customer-data retention policy.
The operator must obtain that policy and its owner from the incident's responsible
team before close-out. Do not infer retention ownership or duration from this runbook.
A completed journal can only reverify its immutable repair; a separately approved
new repair needs a new journal after the previous run is closed.

CI runs the scoped script tests, but the repository's `src/**/*.js` coverage
configuration does not measure this standalone `.mjs` script. Recovery changes
require explicit behavior assertions and code review; the repository's coverage
percentage is not evidence of this script's branch coverage.

The existing fleet backfill is unchanged. Automatic reconciliation after future
alias changes remains separate product work tracked in LLMO-8228. This CLI is an
operator stopgap, not an alias-change reconciliation service.
