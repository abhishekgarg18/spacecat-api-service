# Semrush AIO proxy — operator guide

This document is the runtime reference for the `/v2/orgs/:spaceCatId/brands/:brandId/serenity/*` endpoints. The OpenAPI contract is in [`docs/openapi/serenity-api.yaml`](./openapi/serenity-api.yaml); this file covers what an operator needs to verify a deploy and onboard a customer.

## Market starter recovery

V2 market creation persists the project workspace mapping before configuring or
publishing the new draft. A definite SQL statement rejection compensates only the
draft created by that request; an adopted draft is never deleted. For a newly
created draft, missing mapping acknowledgement or unsuccessful compensation returns
`projectMappingReconciliationRequired` with HTTP 409. Retain the reported workspace
and project IDs for reconciliation; do not retry market creation until the mapping
and draft have been reconciled. A sub-national `geoTargetId` project create is the
exception: its `operationId` record keeps the project, and a retry with the same
`operationId` and body resumes it (see "Sub-national project create and location
search" below). Transport failures and response-shape errors do not
prove that a write was rejected.
An adopted draft retains the mapping error response, including HTTP 503 for
unavailable acknowledgement, without attempting cleanup.

Starter recovery replaces a failed attempt only after fencing its worker and
acknowledging a compare-and-swap of the complete receipt metadata. A checkpoint
committed after the recovery snapshot prevents replacement; it is never discarded.
Recovery contenders use an acknowledged writer snapshot to report the current
worker or saved completion. Unavailable acknowledgement holds recovery without a job.
V2 recovery selects the workspace using both the request's `market` country and
`languageCode`, so same-language markets may live in different child workspaces.

**Bounded checkpoint requests:** dispatch, recovery and checkpoints call the
writer-only `wrpc_cas_starter_operation` RPC. The operation ID, full expected metadata,
patch and dispatch-only result-null requirement are sent in the POST body, never
the URL. A saved forty-prompt batch plus write candidates previously exceeded the
ALB's 16 KiB request-line limit after URL encoding, causing a 414 before SQL ran.
The RPC preserves the complete JSONB snapshot comparison, receipt type, tenant and
worker/nonce bindings, `IN_PROGRESS` status and exact single-row acknowledgement.
Legacy receipts need no new revision field or bootstrap. Concurrent old-style
full-metadata writers still invalidate stale RPC snapshots, and vice versa.

**Release dependency:** merging this caller to `main` deploys the API and the
dedicated worker to production automatically. Merge only after
`db/migrations/20261110135010_wrpc_cas_starter_operation.sql` from
`Adobe-AEM-Sites/mysticat-data-service` is applied in production.
The migration shipped in data-service v5.206.1
([mysticat-data-service#216](https://github.com/Adobe-AEM-Sites/mysticat-data-service/pull/216)),
which the API integration harness pins. No DAL version bump is needed. A missing RPC,
permission failure, storage error or lost acknowledgement must hold the operation;
there is no oversized-URL or weaker-comparison fallback.

A prompt write may already have succeeded when its `promptsWritten` checkpoint
failed. For existing `STARTER_WRITE_UNCERTAIN` operations, recovery ("Try again")
publishes the bound project and completes when every candidate is confirmed; do not
clear the receipt or regenerate.

Publication applies to the whole verified target project, including pending and
concurrent edits. Verification reads the complete unfiltered project inventory,
then attributes each starter candidate by its exact unique name, creator and creation
timestamp, compared to the second because Semrush stores whole seconds. Unrelated
prompts do not contribute to the starter count. Missing or
ambiguous candidate identity holds the operation with `STARTER_WRITE_UNCERTAIN`.
An acknowledged write can complete with a nonempty confirmed subset and its actual
count. Without a write acknowledgement, every candidate needs a distinct published
match before recovery advances; an uncertain write is never repeated, including
historical writes without saved candidates.

## Shared-workspace reads and queued jobs

V2 requires the producer-owned `brand_to_semrush_projects.semrush_workspace_id`
column and its backfill before project operations can resolve a target. The
producer's `brand_to_semrush_projects_fill_workspace` BEFORE INSERT trigger fills
an omitted workspace from the brand's `semrush_sub_workspace_id`, including for
v1 writers. It cannot supply an identity when that binding is absent, repair
existing rows, or reconcile a later workspace reassignment. Before enabling v2,
verify the organization's live mappings identify valid, reachable non-root
workspaces under its root; reconcile missing or stale identities first.

V2 project inventories read all upstream pages before applying the brand's live
project allowlist and any caller pagination. Alias-reconciliation plans use that
same scoped inventory after proving workspace membership and caller reachability.

Synchronous prompt creation and finalization resolve every valid nested locale in
`prompts[]` or `slices[]`. All slices must select one workspace; a cross-workspace
batch or a valid locale without a live mapping returns 409 before upstream writes.
Invalid entries alongside valid slices retain their per-item validation outcomes.

Job polling authorizes the organization and brand before loading the owned job.
Workspace selection comes from the persisted job, not polling query parameters,
and still requires a live mapping. Queued batches revalidate that saved workspace
against live brand mappings, including manual imports with only nested locales.
CSV execution also reuses its saved input locale without changing the target or
workspace-model snapshot.
Market-generation reauthentication uses the site-authorized job's saved target
and still requires the original requester. Dependency retries cover queued
workspace proof, including deferred generation's refreshed proof, not arbitrary
business-handler failures. Reclassification handoff replay does not exchange the
token already forwarded to the child; continuations preserve the accepted
organization and workspace-model snapshot.

An authorized market DELETE with no live mapping for its valid locale returns
204 without selecting an upstream workspace or deleting a project. Incomplete
workspace identity and unavailable mapping storage still fail closed.

Jobs without a boolean workspace-model snapshot fail closed. Drain or explicitly
reconcile pre-deployment project jobs, including in-flight reclassification
continuations, before rollout; never infer their accepted model from a live flag.
V2 reclassification also revalidates every project in the saved active and retry
items against the brand's live mappings in the accepted workspace. A revoked
project rejects the batch with 409 before upstream proof or business dispatch;
unavailable mapping storage remains a retryable dependency failure.
A v1-to-v2 cutover must also allow existing model-resolution
caches to expire before sharing a workspace.

Clearing the default market is a brand-wide configuration update. It retains
organization, brand, activation and configure-capability checks, but does not
select a project workspace or exchange an upstream token. Setting a non-null
default still requires the market's authorized non-root project workspace.

ChatGPT Paid eligibility requires caller IMS proof for v2 brands. If that token is
missing and no other brand establishes eligibility, the request returns HTTP 400.
Each v2 brand is checked across its live owned projects, grouped by their resolved
child workspace. Each workspace requires caller proof, and neither Project Engine
nor Elements fallback reads projects mapped to a different workspace.
Any independently eligible brand or workspace can settle the decision when another
workspace resolution or proof fails, without reading that unproven workspace with
administrator credentials. If none establishes eligibility, the proof failure
remains an error.

## Project-scoped social reports

V2 URL Inspector owned-URL and domain-URL reads retain the Markets-derived region
metadata when `projectId` is omitted. Metadata enriches only the effective owned
project set; missing metadata never changes the request to a workspace-wide read.
Project UUIDs match case-insensitively without changing the authorized IDs or their
order. Explicit `projectId` selections use project-only descriptors and do not
perform the Markets region lookup.

URL Inspector filter-dimension regions use the same case-insensitive project
identity for the v2 owned-project filter and SpaceCat brand/locale enrichment.
The response retains each raw Markets `semrush_project_id`; foreign regions stay
excluded.

V2 `brand-presence/subreddits`, `brand-presence/reddit-threads` and
`brand-presence/youtube-videos` require exactly one explicit `projectId`. The project
must belong to the brand's live mappings in the selected non-root workspace.
Repeated IDs, including case variants, count as one project. Once workspace
authorization succeeds, omission and multiple distinct IDs return HTTP 400,
even if the brand has only one mapped project. Ambiguous workspace selection
returns HTTP 409 before project-selector validation, including when the selector
is omitted. Each report queries that project only; there is no cross-project statistics
aggregation. V1 retains its workspace-wide default and existing single-project
selection behavior.

## Brand Claims response feed

Execution reads use the caller's IMS bearer token for interactive users, including
dated/range GET, full `latest=true` discovery, and v2 HEAD history reads. A session
JWT is not an upstream IMS credential: session callers must also send an
`x-promise-token`, which is exchanged through the existing Semrush token flow.
V2 retains caller workspace reachability checks and reuses that IMS identity for
the execution read. User execution reads do not require Enterprise credentials.
S2S consumers retain Enterprise OAuth with `SEMRUSH_ENTERPRISE_CLIENT_ID` and
`SEMRUSH_ENTERPRISE_CLIENT_SECRET`; their bearer is never forwarded as an IMS token.
Rejected or missing user credentials never fall back to machine authority.
Shared snapshot-backed metadata (`latest=true&metadataOnly=true` and v1 HEAD)
retains its existing cache/provider authentication and may need service credentials
for refresh; it does not switch the shared cache to a user's identity.
V1 snapshot-backed metadata does not require a promise token. V2 metadata-only reads
still validate caller workspace reachability before accessing the snapshot, so
session-JWT callers must send `x-promise-token` even with
`latest=true&metadataOnly=true`. Provider authentication does not replace this
caller workspace-validation requirement.

`GET|HEAD /v2/orgs/{spaceCatId}/brands/{brandId}/serenity/brand-presence/responses`
accepts `date=<exact execution date>` or both `startDate` and `endDate` for GET,
and still requires `date=<Monday>` for legacy HEAD.
Omit both `geoTargetId` and `languageCode` for a brand-wide
read; supply both for the existing market read. Exactly one selector or any repeated
query key returns 400, including repeated unknown keys or identical values.

On dated GET, `platform=search-gpt,chatgpt-paid` selects multiple models (or platform
aliases); omission defaults to `search-gpt`. Duplicates collapse in input order,
and well-formed new model codes are forwarded without catalog substitution.
Empty selections and `all` return 400. Optional URL-encoded `prompt` adds an exact
text filter, preserving case and whitespace; blank values return 400. Both filters
apply to rows and pagination counts in brand and market modes. HEAD availability
and `latest=true` discovery remain unchanged and reject either filter.
Both brand and market response slices include `models`, an array of the resolved,
deduplicated model codes in selection order, alongside the unchanged legacy `model`
CSV string. With no platform filter, `models` is `["search-gpt"]`.
Exact-date and date-range GET both default to `pageSize=500` and honor explicit
integer values 1-500. Callers wanting 100 rows must send `pageSize=100`; selecting
a range never overrides the requested size. Platform count does not affect pagination.
`page.pageSize` reports the effective limit; `offset` and `nextOffset` continue to
count actual rows. The existing byte limit still applies, so the requested number
of rows is not guaranteed to fit. For a confirmed byte-limit failure, retry the same
date or range and offset with a smaller `pageSize`; no date-scope change is required.
GET range bounds are inclusive and must be valid YYYY-MM-DD dates with
`startDate <= endDate`; an equal start/end is allowed. A range may cover at most
56 inclusive calendar days (eight weeks); wider ranges return 400 before any
upstream count or page requests. A supplied `date` always
takes precedence: start/end are ignored even if incomplete or invalid. An invalid
`date` is rejected rather than falling back to the range. Existing `date` requests
retain `slice.date` and the existing envelope; range-only requests expose
`slice.startDate` and `slice.endDate` instead. Ranges apply to rows and counts.
HEAD still requires its non-future Monday `date` and ignores start/end when date
is supplied; `latest=true` does not accept range bounds.

V1 brand mode makes one combined Elements request per page, without `project_id`.
The selected models, inclusive date bounds, and stable
`project_id asc,prompt asc,model asc,date asc` ordering apply. It does not fan out
over markets or re-sort rows by market. `page.rowCount` is the brand-total upstream
count; offsets and `nextOffset` remain in that global ordering.
`slice` is `{scope: 'brand', date, model, markets}`, with model codes joined by commas
(`search-gpt` by default) and optional `prompt` only when supplied. Its `markets`
preserves the live owned locale values and order from
`GET /v2/orgs/{spaceCatId}/brands/{brandId}/markets`, projected to
`{geoTargetId, languageCode, region}`. Discovery additionally exposes
`semrushProjectId`; Claims slice market entries remain locale-only.
Each row adds `market: {geoTargetId, languageCode, region}` or `market: null` when
its project is unknown, deleted, or not a live owned mapping. Such rows remain in
the v1 feed and count. V2 brand mode counts and pages only live mapped projects in
stable project-ID order; unknown, deleted and unmapped projects are outside its corpus.
No live markets returns 404 on dated reads, not proof of no history.
Market mode adds no row or envelope keys.

Attribution is server-authoritative: brand mode replaces any upstream `market`
metadata with the live mapping or null. The API does not drop deleted-project rows
from the v1 feed: doing so changes brand totals and offsets.
The catalog projection deliberately uses the markets endpoint's whole-country and
nonblank-language rules, without adding a project-ID gate. A catalog market whose
project ID is missing remains in `slice.markets`; unmatched rows have null attribution.
All-subnational mappings produce an empty catalog and therefore 404. Consumers
must not interpret a dated read's 404 as authoritative absence of historical input.

### Latest Claims input

**Opt-in metadata discovery:** append `metadataOnly=true` to `latest=true` to
avoid downloading responses solely to discover dates/run identity. The descriptor
is `{available: true, date, model: "search-gpt", markets}` with existing market
mapping fields but **no top-level or per-market runIds**. Default discovery below
is unchanged, so the deployed worker continues receiving native IDs until it opts in.

The SEO project aggregate `3e4a4ff3-2c1e-430c-b693-4e4669d0770b` executes in the
configured `SEMRUSH_PROMPT_USAGE_WORKSPACE_ID` (currently
`00817fcf-9fd0-4723-837b-34c0ff43620b`), using Enterprise OAuth and the unwrapped
`filters.typed_simple` request. That execution workspace is not an ownership
filter. Before selecting anything from its global inventory, match the row's
`customer_ws_id`, `workspace_id` and `project_id` against the authorized
organization's parent workspace, resolved brand workspace and live owned mappings.
Labels are never ownership evidence. Mismatched owners and duplicate project IDs
fail explicitly; global customer inventory is never returned. Any missing owned
project returns retryable 503 with `Retry-After` equal to the snapshot's remaining
lifetime (rounded up to seconds), never partial results or confirmed absence.
Malformed or duplicate rows with a valid project ID mark only that project
unusable; selecting it fails with 502, while unrelated owned projects still work.
Unattributable invalid IDs cannot establish ownership and are counted in a safe
warning. A malformed aggregate envelope remains a global failure.

The literal `latest_execution_day` selects the exact date (no +1 conversion).
Take the maximum among owned mapped projects and include only contributing
markets, in catalog order. Null days on all owned projects confirm absence;
older non-null dates remain available. The aggregate refreshes daily at 10:00
Europe/Berlin across all models, so the descriptor's fixed `search-gpt` selects
the subsequent dated acquisition, not an aggregate model filter or completion
guarantee. It may lag newer responses and cannot identify rare same-day reruns.
Provider context:
https://adobesemrush.slack.com/archives/C0B02FWQYBF/p1794575147913449

A global S3 snapshot under `semrush/claims-project-metadata/v2/` is partitioned
by Enterprise client/execution workspace/bucket. Provider freshness is **two
hours**; each warm Lambda retains a project-ID Map and revalidates S3 every
five minutes. Reading S3 never renews provider freshness. `X-Snapshot-Fetched-At`
and `X-Snapshot-Fresh-Until` propagate original timestamps on cache-backed
descriptors, always with `Cache-Control: no-store`. A cold Lambda uses the fresh
S3 snapshot; a missing/expired snapshot is fetched and persisted. Warm concurrent
refreshes coalesce; separate Lambdas may independently refresh, without DynamoDB
or a distributed lease. Failed cache reads/writes, invalid schema/dates and
provider failures are errors, not false availability or stale-cache fallback.
Failed refreshes have a separate five-minute warm-Lambda cooldown, overridden by
a valid upstream retry hint. Errors during that cooldown carry its remaining
`Retry-After` and perform no S3/provider I/O. Missing-project 503s retain the
snapshot and do not enter this cooldown or force refresh; S3 reads do not renew
age, and provider refresh occurs at expiry. The daily upstream build can still
omit a newly mapped project after a refresh, so retry does not promise completion.
Cooldown responses retain 503 for cache I/O/non-transport refresh faults, 502 for
transport/schema/decoded-size faults (including invalid fresh snapshots), and
429 for provider rate limits. These metadata-only retry headers do not
change legacy discovery or other Elements routes. Owned-project validation errors
are separate from refresh failures and do not enter the cooldown.
The Enterprise transport's existing OAuth-principal cooldown is shared with other
Enterprise S2S routes; metadata does not bypass it. Valid HTTP-date rate-limit
hints are converted to remaining whole seconds, like delta-seconds hints.
Fractional numeric hints round up to whole seconds. Metadata 502s use no-store,
including owned-project validation failures that have no Retry-After.
The versioned snapshot persists only project IDs, parent/brand workspace IDs and
normalized dates (or explicit unusable-project markers), not provider labels or
usage counts. An expired snapshot is refreshed before indexing its obsolete rows.
The aggregate alone has a bounded **16 MiB decoded** upstream/snapshot ceiling.
Existing answer-page ceilings remain unchanged. No new configuration is needed.
Deploy this additive API first, then opt the worker into metadata discovery;
dated Mystique acquisition and source-event schema remain unchanged.

`GET .../brand-presence/responses?latest=true` is a no-store, customer-authorized
discovery request; it cannot be combined with date, market or pagination parameters.
It returns `{available: true, date, model: "search-gpt", runIds, markets}` for the
latest usable actual execution date, regardless of report week. The canonical
`runIds` set is collected from every selected-date page across live owned market
projects, before any consumer sampling. Deleted/unknown/unmapped projects never
contribute run identity. Confirmed empty histories, no live projects, or a confirmed
Serenity-disabled owned brand return HTTP 200 `{available: false}` with
`Cache-Control: no-store`. The inactive-brand case applies only to brand-wide GET
with `latest=true` (optionally `metadataOnly=true`), after authentication,
organization access, brand ownership,
product/capability checks, and query validation. It does not require a Semrush workspace
or read project history. A brand flag overrides the organization flag; a successful
read with no applicable flag or an explicit false confirms inactivity. Unavailable,
failed, or inconclusive flag reads remain errors, not absence. Dated GET, market GET,
HEAD, and all other Serenity endpoints retain their existing inactive-brand 404.
A 404, malformed response, missing run ID, ownership gap,
throttling, timeout or other error must not trigger S3 fallback.
The descriptor's `markets` contains only markets with rows on the selected date,
each carrying its own sorted unique `runIds`. A lagging market is omitted, not
silently advertised as covered. All-unmappable live projects return 404 (configuration
gap), not `available: false`. Discovery validates upstream execution dates with
one day of tolerance ahead of UTC to accommodate project-local timezones; this
is not an allowance for future request dates on legacy HEAD. HEAD still requires
a non-future UTC Monday and uses the prompt-usage snapshot, not discovery rows.
The descriptor inventories visible rows;
without a vendor completion signal, it does not prove a day's runs have finished.

Discovery reads one newest row per project (concurrency 4), then only the selected
date's pages; it never downloads full historical response corpora. Limits are
100 projects, 20,000 date-scoped rows, 25 seconds overall, 20 seconds per call and
the configured per-response upstream byte ceiling. The 20,000-row cap is a safety
ceiling, not guaranteed capacity within 25 seconds: date-scoped pages are fetched
sequentially at up to 500 rows each, and preceding project lookups consume the same
overall budget. Time exhaustion can therefore occur well below the row cap.
Exceeding a limit is an explicit error requiring operator attention, not an empty
result. Discovery also emits one count-only warning when live owned projects are
excluded because they cannot map to supported markets, including before an
all-unmappable 404; the warning uses request/hashed-brand context, not project or
workspace identifiers.

Deploy Mystique daily-date/native-run compatibility first, this API second and the
worker selector last. The worker freezes the actual date in its legacy `monday`
field and carries optional `run_ids` without changing event schema 2/policy 1.
No new worker selection flag is required.

Mystique is currently the only consumer of this endpoint and uses S2S authentication.
Its execution reads retain Enterprise OAuth, so no existing-client authentication
migration is required.
Before onboarding interactive consumers, ensure they send `x-promise-token` alongside
their session JWT and that their IMS user has access to the target Semrush workspace.
Enterprise OAuth is reserved for S2S execution reads; user-authentication failures
never fall back to machine credentials.

V1 workspace-wide Elements reads rely on the brand-exclusive sub-workspace binding
(`brands_semrush_sub_workspace_id_key`). V2 workspaces may contain several brands;
their Elements reads use only the brand's live mapped project allowlist. Both
models refuse organization-root project targets. Live market uniqueness is enforced by
`uq_brand_to_semrush_slice_live`; project ownership by `uq_brand_to_semrush_project`.
The feed preserves catalog values/order even if invalid duplicate mappings bypass
those database constraints; it does not silently deduplicate them. Market mode
continues to reject ambiguous mappings with 409. The shared catalog builder emits
one aggregated warning for invalid locations/languages per request, not per row;
that diagnostic is intentionally retained rather than suppressing data-quality errors.
Duplicate query rejection is intentional in both modes; consumers must send each
key once, and a market fallback is not permission to retry duplicate keys.

V1 HEAD reads its customer's rows from the shared prompt-usage snapshot (see below). A brand is ready
when its `latest_execution_day` is on or after the requested Monday, in UTC.
Optional market selectors still undergo ownership checks, but readiness is brand-wide,
not market/model-specific.
V2 HEAD uses the caller's promise-authenticated Elements transport to probe the
latest execution date of each mapped project, narrowed to the requested market
when supplied. It neither reads workspace aggregates nor scans response pages
for run IDs, so availability does not depend on the discovery row ceiling.
`X-Response-Available` is `true` or `false`;
`X-Latest-Execution-Day` is included when known, along with `X-Snapshot-Fetched-At`.
For deployed admission callers, `X-Response-Row-Count` remains as a deprecated **0/1
availability indicator**, not an exact count. Errors omit these headers.
The response is bodyless with `Cache-Control: no-store`. GET retains exact
pagination and byte ceilings.

### Shared global prompt-usage snapshot

`GET /v2/orgs/{spaceCatId}/serenity/prompt-usage/snapshot` returns `{ data, fetchedAt, freshUntil }`.
The existing `/serenity/prompt-usage` prompt-library endpoint remains unchanged.
`data` contains the customer's workspace aggregate rows: `customer_ws_id`, `workspace_id`,
`workspace`, `latest_execution_day` (nullable), `projects`, `source_prompts`,
`origin_ai/human/other`, and the `src_*` counts. It replaces per-brand/project/tag
report queries. Call once per organization; the organization-access and LLMO FACS
gates apply before cache access. The parent workspace is resolved server-side.
IMS bearer-token callers must have access to the organization named in the URL;
denied callers receive 403 before the cache is read. No brand ID or Semrush
promise token is required for this organization-level snapshot.

Snapshot GET and v1 HEAD share one 24-hour, all-customer snapshot of SEO element
`919badf7-4e58-4f65-af8f-1c829c0a29d6`, using the admin technical account with
`filters: { typed_simple: {} }`. The upstream URL uses the server-configured
`SEMRUSH_PROMPT_USAGE_WORKSPACE_ID`, never the requesting customer's workspace.
Semrush's supplied execution workspace is `00817fcf-9fd0-4723-837b-34c0ff43620b`;
a live check on 2026-10-28 returned 933 workspaces across 193 customer workspace IDs
in one unfiltered request. This is an execution context, not a customer filter.
Confirm access with the deployment's admin key before enabling the feature.
After authorization, both routes filter the shared snapshot by the organization's
server-resolved `customer_ws_id`; other customers' rows are never returned.
For v1 FACS-enabled, resource-scoped LLMO callers, the snapshot is further narrowed
to workspaces belonging to brands they may view. No viewable brands yields empty
`data` with the snapshot's freshness metadata; visibility lookup failures return
an error. Org-wide grants and existing FACS bypasses retain all customer rows.
Under v1, grants for unprovisioned brands (no sub-workspace), no grants, or only
`can_configure` grants also yield 200 with empty `data`, not 403. This is a
visibility-filtered collection, so an empty result alone does not establish that
the organization has no usage. Grant discovery is complete; workspace bindings
are read in bounded, projected batches and incomplete reads fail explicitly.
Under v2, brand-only resource grants return 403 before snapshot access: shared
workspace aggregates cannot be attributed safely to one brand. Organization-wide
callers retain the complete customer snapshot. The model flag is read fresh and
an unreadable flag fails closed instead of authorizing v1-style narrowing.
S2S consumers retain `brand:read`, matching the brand-level usage and Claims
admission surfaces; the prompt-library allocation endpoint remains separate.
A snapshot fetched before HEAD's requested Monday
is refreshed. Within the TTL, new execution days and newly added workspaces may
remain invisible until the next refresh. Empty results/null execution days mean
unavailable; invalid schemas and cache failures never become successful negatives.

DynamoDB stores strongly consistent metadata and a conditional 60-second refresh
lease per credential/execution workspace, shared by every customer. The upstream call is bounded to 20 seconds without
transport retries. Validated snapshots are immutable S3 objects; publication requires
the current owner and an unexpired lease. A crashed worker's lease can be taken over,
but an obsolete worker cannot publish over its replacement. This is single-flight,
not exactly-once: a crash after upstream fetch can require a later repeat.
Contenders wait up to four seconds, then return 503 with `Retry-After`.
Failures preserve previous snapshots without extending freshness and record retry
cooldowns. All customers share the same lease and upstream Retry-After cooldown;
there is no per-customer refresh fan-out. Other Semrush features still consume the
same external quota.

Deploy the infrastructure and audit-worker's retryable 503 admission deferral
support before enabling these API changes. Configure API-service Vault before
deploying the API:

- `SEMRUSH_PROMPT_USAGE_CACHE_TABLE`: `<profile>-semrush-prompt-usage-cache`
- Existing `S3_BUCKET_NAME`: must point to `<profile>-importer`, where the cache
  IAM permissions and seven-day lifecycle apply.
- `SEMRUSH_PROMPT_USAGE_WORKSPACE_ID`: the fixed execution workspace supplied by Semrush
- Existing `SEMRUSH_ENTERPRISE_CLIENT_ID` and `SEMRUSH_ENTERPRISE_CLIENT_SECRET`.

The infrastructure IAM module provisions the encrypted on-demand DynamoDB table
and Lambda grants; importer lifecycle removes immutable cache objects after seven
days (well beyond their freshness window). Never delete metadata to release a lock.
The cache deliberately shares the importer bucket under the reserved
`semrush/prompt-usage/v2/` prefix, covered by the cache-specific IAM and lifecycle
rules for `semrush/prompt-usage/`. It does not need a dedicated bucket.
The namespace hashes the fixed Enterprise endpoint, OAuth client ID and execution
workspace, never secrets. Both nonblank OAuth credentials are required before cache
reads. Client-ID or workspace changes select a cold namespace; rotating the secret
for the same principal preserves fresh data. Existing v1 objects age out normally;
there is no backfill, deletion, new storage resource or retention change.
Verify the bucket target in every deployment environment, including stage and
ephemeral. DynamoDB metadata stores object keys, not bucket names: changing the
bucket while a snapshot is live requires migrating its objects or coordinating
snapshot expiration before switching; this change does not migrate objects.
Callers must honor 429/503 `Retry-After`; they must not retry in a tight loop.
The supplied GM fixture contains only one customer. Multi-customer tests cover
shared refreshes and isolation; the live check above confirms cross-customer
scope for the technical account.

For the earlier brand-wide execution-feed rollout, independently of the snapshot
cache prerequisites above, the human-controlled deployment order is:

1. Land the [specification amendment](https://github.com/Adobe-AEM-Sites/mysticat-architecture/pull/102) (merged).
2. Deploy this additive API brand mode to production.
3. Deploy Mystique's brand walk with per-market fallback on 400, compatible with old and new APIs.
4. Only after the API and every Mystique pod are live, deploy audit-worker's single brand HEAD and removal of `MAX_MARKETS`.
5. Remove per-market fallbacks after soak.

Mystique must preserve its legacy digest/row identities independently of the API's
global project ordering. New audit-worker checkpoint-free 429 deferrals cannot be
consumed by old workers requiring checkpoint arrays; drain or reconcile new
deferrals before worker rollback or mixed old versions. This API change neither
merges nor deploys those consumers.

Unit and PostgreSQL integration tests cover the brand-wide execution-feed mode,
query validation, attribution, counts, pagination, and authorization. That mode
reuses the existing route/auth wiring. The shared snapshot cache additionally
requires the AWS resources and consumer retry handling described above.

## Prompt deletion audit logs

Subworkspace bulk deletions emit one `Serenity prompt delete`
message per prompt attempted upstream, with a JSON payload containing the
organization, brand, workspace, prompt ID, market, caller, and outcome.
`promptText` contains the trimmed text supplied in the delete request, with
secret patterns redacted by the shared feedback-redaction helper before truncation
to 1000 characters. `promptTextSource: "request"` identifies its provenance;
`promptTextTruncated: true` is present only when the redacted text exceeds the cap.
The text is the final payload field, after the outcome metadata. The field is
omitted when the request supplies no nonblank string text; no upstream lookup is
performed. Request-supplied text is not independently verified against Semrush.
Text metadata is omitted with the text. Secret redaction does not remove general
personal data; retention and access approval for customer prompt content in the
log index must be confirmed before production rollout.

Successful deletions use INFO with `outcome: "deleted"`. An upstream 404 also
includes `alreadyGone: true`. Failed deletions use ERROR with `outcome: "error"`,
the upstream HTTP `status`, and a redacted `message`. `promptText` is included
for all three outcomes when supplied. JSON serialization escapes embedded
newlines so each audit event remains one log line.

```spl
index=dx_aem_engineering sourcetype=dx_aem_sites_spacecat_backend_prod
service=api-service "Serenity prompt delete"
```

## Prompt deletion ledger

Successful Semrush deletes on three paths are also recorded in the data-service table
`serenity_prompt_deletion` through `wrpc_record_serenity_prompt_deletions`:

| Delete path | `reason` | Rows |
|---|---|---|
| `POST /serenity/prompts/bulk-delete` | `prompt` | One per successful target, excluding already-gone projects, `prompt_count: 1` |
| `DELETE /serenity/markets/:geo/:lang` | `market` | One per deleted project, with its live prompt count read just before the delete |
| `POST /serenity/deactivate` | `deactivate` | One per deleted project, with its live prompt count read just before that delete |

Recording is best effort. A failed count or write never changes the delete response.
Provisioning cleanup never records rows. Ledger rows hold ids, market, count and a nullable
caller id, never prompt text.

### Prompt deletion detail (reason = prompt only)

`POST /serenity/prompts/bulk-delete` may additionally write one row to the private
`serenity_prompt_deletion_detail` table, one-to-one with the ledger event, through the same
`wrpc_record_serenity_prompt_deletions` call (an optional `detail` object on the row, validated
and normalized server-side). It holds the request-supplied prompt text (`prompt_text_source:
"request"`, the same provenance as the audit log above — not independently verified against
Semrush) and the request's normalized `removal_reason`/`removal_note`, whichever of the three
the request actually supplied; a row with none of them writes no detail. `reason`/`note` are one
value per bulk-delete call, applied to every target it removed; text is per-target, from that
target's own request entry. Never written for `market`/`deactivate` ledger rows (those have no
individual prompt), and never the caller id or any person-identifying field — detail and actor
are recorded through entirely separate columns.

Attachment is first-occurrence-only: within one batch, only the first occurrence of a prompt's
canonical key (brand, prompt id, geo, language) is the one actually inserted into the ledger
(`ON CONFLICT DO NOTHING`), and only that inserted event gets detail. A duplicate target in the
same or a later batch is skipped entirely — it neither replaces the stored detail nor adds its
own, by the same existing idempotency the ledger already had.

**Repair / top-up.** A reason=prompt event recorded before this detail capture existed (or whose
detail capture itself failed) has no detail row and is not retroactively filled by any live path.
The only repair is the owner-only `wrpc_backfill_serenity_prompt_deletion_details` import (not
exposed through PostgREST): it matches a candidate strictly by canonical key AND an exact
`deleted_at`/`deleted_by` match (any disagreement quarantines the candidate rather than
overwriting), writes only fields the stored row is still missing, and never creates an event or
writes an actor. It is the same mechanism a historical backfill import uses, so an event detail
can arrive well after the delete; querying it by `asOf` is not evidence the detail did not exist
at an earlier point.

**Historical scope.** `/prompts` includes retained text only for deletions on or after
`2026-10-15T00:00:00Z`, enforced by the data-service reader even if an import later attaches text
to an older event. `/events` includes older metadata but never prompt text. October 15 is the
read cutoff, not a deployment date or retention policy. Saving new deletion details begins when
this feature is deployed; historical text exists only where a verified import supplies it.
Archive-transported request text keeps `prompt_text_source = "request"`.

The ledger is authoritative for deletion identity, time, actor and counts; its private detail row
supplies the retained text/reason/note returned by the history API. S3 product feedback is a
separate best-effort analytics copy and is never read to construct deletion history.

New detail text and notes pass through the shared secret-pattern scrubber before storage; notes
are scrubbed before their 500-character cap. This is not a guarantee that all personal data is
removed. Returned content is caller-supplied, untrusted text; consumers must not render it as HTML.
Date query values must URL-encode a positive offset's `+` as `%2B`. Continuation cursors are opaque,
unsigned encodings; authentication, current ownership and cursor scope are checked on every read.

Market and deactivation counts use the published view, which can lag while a publish is pending.
Selected-prompt recording follows the existing batch-success result, without reconciling prior
per-prompt state. If Semrush accepts already-absent ids in a successful mixed batch, those targets
can still be recorded. Deactivation market fields may be null when a mapping is unavailable;
summaries aggregate by brand and reason, not market. Zero-count project rows are retained but add
nothing to the summary. Deactivation awaits each project's count, delete and record before moving
to the next project, so latency grows with project count.

`GET /v2/orgs/:spaceCatId/brands/:brandId/prompt-deletions` returns
`{ total, prompt, market, deactivate }` from `rpc_serenity_prompt_deletion_summary`. It checks org
access and that the brand belongs to the org, then sums by brand id alone. Deletes recorded under a
previous org therefore stay visible. It does not call Semrush and works for pending and deactivated
brands. A summary field that is not a safe non-negative integer fails the request with 500 instead
of being coerced.

### Failure tokens and alert

Each failure is one `error` line: an exact token followed by a JSON payload. Neither payload carries
prompt text or the caller id.

| Token | Emitted when | Payload |
|---|---|---|
| `Serenity prompt deletion record failed` | The ledger write is rejected, throws, or answers an unexpected shape; or a market/deactivate `afterDelete` hook throws | `organizationId`, `brandId`, `reason`, `rowCount`, `message` (flat-market hook: `projectId` instead of `rowCount`; deactivate hook also adds `phase`; a reason=prompt batch that also failed its detail-stripped retry adds `detailDropped: true`) |
| `Serenity prompt deletion count failed` | The live prompt count before a market or deactivate delete is missing, invalid or fails; or a deactivate `beforeDelete` hook throws | `organizationId`, `brandId`, `workspaceId`, `projectId`, `message` (hook failures: `reason`, `phase`, `projectId`, no `workspaceId`) |

A third, `warn`-level token covers the one case that is not a failure of the ledger write itself:

| Token | Emitted when | Payload |
|---|---|---|
| `Serenity prompt deletion detail dropped` | A reason=prompt batch's enriched write was rejected (see below) and the detail-stripped retry succeeded | `organizationId`, `brandId`, `reason`, `rowCount` — no `message`, since there is nothing safe to attribute the rejection to |

**Why a batch can need the retry at all.** The live writer validates and inserts a whole batch as
one RPC call; a single row's invalid optional `detail` (reason=prompt only — see "Prompt deletion
detail" above) fails validation for every row in that call, before any row is inserted. Recording
therefore makes one bounded, once-only retry with `detail` stripped from every row whenever the
first attempt failed and at least one row carried a `detail` key, so the canonical ledger rows —
ids, market, count, actor — are not lost over one rejected detail payload. The rejected enriched
payload is never resent as-is or repaired; the retry is plain rows only. A batch with no `detail` on
any row is unaffected: one attempt, no retry, identical to the pre-detail behavior. If the retry also
fails, the final failure is reported under the usual `Serenity prompt deletion record failed` token
(with `detailDropped: true`), exactly as a plain-ledger failure would be, just for the stripped rows.

A rollout mismatch where the deployed data-service writer does not yet accept `detail` can also
produce the detail-dropped warning. Release the containing data schema before deploying these
callers; repeated warnings indicate missing optional detail and require investigation.

These alerts indicate possible history gaps, not customer-facing delete failures. A count failure
can be followed by a successful delete without a ledger row, or by a failed delete with no history
to record.

Production query (group by the fixed token, not each distinct JSON payload):

```spl
index=dx_aem_engineering sourcetype=dx_aem_sites_spacecat_backend_prod service=api-service
("Serenity prompt deletion record failed" OR "Serenity prompt deletion count failed")
earliest=-15m
| rex field=message "(?<deletion_failure>Serenity prompt deletion (?:record|count) failed)"
| stats count by deletion_failure
```

Alert: run this query every 15 minutes and trigger when `count > 0`. Route it to the Mysticat
firefighting rotation. It must exist before the writer reaches prod. Gate G0 exported
`Serenity prompt delete` lines from this same index, sourcetype and `service`, so api-service prod
logs do reach Splunk.

Response:

- **`prompt` record failure:** repair from the `Serenity prompt delete` audit log while it is still
  retained, using the data-service backfill loader. Ledger writes skip rows that already exist, so a
  repair cannot double count.
- **`market` or `deactivate` failure:** the project is gone upstream, so its count cannot be
  reconstructed. Record the gap.
- **Count failure followed by a failed delete for the same project:** benign. Nothing was deleted, so
  no row was expected. A Semrush outage produces this pattern.

## Scoped prompt type repair

For a preservation-only repair of existing branded/non-branded selections, use
[`serenity-retype-repair.mjs`](../scripts/serenity-retype-repair.mjs) and its
[operator runbook](../scripts/serenity-retype-repair.md). It defaults to dry-run,
requires explicit complete workspace scope and exclusive maintenance for writes,
and verifies Project Engine preservation before Elements membership. Use this
entry point rather than the fleet-oriented `serenity-retype-backfill.mjs` when
prompt metadata and all non-type tags must remain unchanged.

## Project intent normalization (LLMO-8568)

[`serenity-intent-reclassify.mjs`](../scripts/serenity-intent-reclassify.mjs)
re-classifies the prompt intent of explicitly listed projects of one migrated brand
with the current Serenity classifier. Each project's prompts end up with exactly one
intent value; other tags are kept. `serenity-job-runner-ops.mjs reclassify …` runs
the same command. There is no API endpoint for it.

**Having the tool does not mean the work is approved.** The classifier rules are
unit-tested and reviewed, not empirically validated. Two things still need their own
approval:

- Live evaluation, through `serenity-intent-eval.mjs predict --confirm-live`.
- Normalizing any customer project. This requires agreed pilot projects, an exclusive
  editing window, and a separate approval to enqueue.

Do not report a brand as normalized until `status` shows `completed` for every
project in it.

**Run it in this order:**

1. Run `dry-run` and review its output. It changes nothing upstream.
2. Run `enqueue` for **one** project at a time, with explicit confirmations and a
   freshly minted promise for that project.
3. Run `status` until every project is `completed`.
4. Run `resume` only if a run stalls.

`dry-run`, `status` and `resume` take every project of the run at once:

```bash
node scripts/serenity-intent-reclassify.mjs dry-run --env prod \
  --brand-id <uuid> --workspace-id <brand sub-workspace uuid> \
  --project-ids <uuid>,<uuid> --run-id <new uuid> \
  --checkpoint /abs/private/dir/checkpoint.json \
  --change-log /abs/private/dir/change-log.jsonl
```

`enqueue` uses the same scope options but takes at most one not-yet-enqueued project:

```bash
node scripts/serenity-intent-reclassify.mjs enqueue --env prod \
  --brand-id <uuid> --workspace-id <brand sub-workspace uuid> \
  --project-ids <one uuid> --run-id <same uuid as the dry-run> \
  --checkpoint /abs/private/dir/checkpoint.json \
  --change-log /abs/private/dir/change-log.jsonl \
  --confirm-enqueue --clean-draft-confirmed --exclusive-editing-window-confirmed \
  --classifier-hash <reviewed sha256> --promise-token-file /abs/private/promise.json
```

**Configuration comes only from the environment:**

- `AWS_ENV` must equal `--env`.
- `POSTGREST_URL` is required for every operation; set `POSTGREST_API_KEY` too where
  the environment needs one.
- `dry-run` and `enqueue` also need `SEMRUSH_IMS_TOKEN` (a human IMS access token from
  the approved interactive flow) and `SEMRUSH_PROJECTS_BASE_URL`.
- `enqueue` and `resume` need `SERENITY_MARKET_JOBS_QUEUE_URL` and `AWS_REGION`.

The command never runs `mysticat` or Vault, and never mints a credential.

**The checkpoint and change log are private files.** They must sit in an owned `0700`
directory outside any Git repository, and the files are written `0600`. They record:

- prompt ids and text hashes;
- each prompt's intent tag ids from before the run;
- classifier and inventory identities.

They never record prompt text or credentials. They are still customer-derived data:
keep and dispose of them under the incident's retention policy.

**What `dry-run` does:**

- Resolves the brand's own migrated Semrush sub-workspace, with no fallback to any
  other workspace, and refuses a `--workspace-id` that does not match it.
- Refuses any project that is not in that sub-workspace's live project list. It never
  uses `BrandSemrushProject` rows and never defaults to every project.
- Reads each project's complete prompt inventory. A partial list is refused, not
  counted.
- Prints only aggregates and hashes: prompts with one, no or several intents; counts
  per intent value; the inventory identity.
- Makes no model calls and creates no tags. It writes nothing upstream, enqueues
  nothing and publishes nothing.

These blockers stop a project:

| Blocker | Meaning |
|---|---|
| `DRAFT_NOT_CLEAN` | Unpublished draft edits or an active publish. |
| `INTENT_ROOT_SPLIT` | A pre-rename or duplicate intent root. |
| `INVENTORY_INCOMPLETE` | The inventory read was incomplete. |
| `ID_LESS_TAG` | A tag without an id. |

**What `enqueue` requires:**

- `--confirm-enqueue`, `--clean-draft-confirmed` and
  `--exclusive-editing-window-confirmed`.
- `--classifier-hash`, matching both the dry-run checkpoint and the local classifier.
- `--promise-token-file`: an absolute path to an owned `0600` JSON file,
  `{"audience":"semrush","promise_token":"…"}`, holding an already-minted
  Semrush-audience promise. `mysticat auth token` gives IMS or session access only. It
  does not produce a Semrush promise, and the promise is never accepted as an option.

**One fresh promise per project run.** The worker exchanges a run's promise at every
hop and invalidates it when the run ends, so one promise can never serve two runs.

- `enqueue` accepts at most one not-yet-enqueued project per invocation. Projects
  already recorded in the checkpoint may be listed beside it.
- Mint a freshly minted promise for each project run, through the approved interactive
  flow.
- Discard (delete) the promise file right after `enqueue`.
- The checkpoint keeps only a keyed fingerprint (HMAC-SHA256, with a private random key
  stored in the checkpoint) of each promise it used. A promise already used for another
  project in the same checkpoint is refused. Freshness across checkpoints is the
  operator's responsibility.

**How `enqueue` behaves:**

- It re-reads ownership and the inventory. It refuses if prompts, text or intent tags
  changed since the dry-run.
- It starts the deferred run for the one new project, with run id
  `<run-id>/<project-id>`.
- A project whose job is already recorded in the checkpoint is reported as
  `already_enqueued`. That repeat does not read the credential and does not call the
  producer.
- A job that exists but is not yet recorded is reused only when the checkpoint retains
  its original pending enqueue record. It gets no new row, and its token is not changed.
  Its inventory is not compared with the dry-run again, because its worker may already
  have changed the intents. Without the original job or enqueue proof, adoption is
  refused; recover with the original checkpoint, not a different promise.
- Before it starts a run, `enqueue` records the attempt in the checkpoint. While that
  record is there, `dry-run` refuses to overwrite the checkpoint, so an interrupted
  `enqueue` cannot lose the rollback record.
- An `enqueueIntent` without a recorded job reserves its promise. Until it is recovered,
  a new enqueue for another project is refused, even with a different promise. Rerun
  `enqueue` for the same project, run id and checkpoint; an already-queued job is adopted
  without replacing its token. Do not delete the marker or overwrite the checkpoint to
  bypass recovery.

**`status` is read-only.** It follows each run's continuation jobs and reports one of:

| Status | Meaning |
|---|---|
| `pending` | A hop is still running or waiting for redelivery. |
| `failed` | A hop failed. Its error code and retryable flag are shown. |
| `incomplete` | The run ended short; a reason is given (see below). |
| `completed` | Every prompt was verified with exactly one intent. |
| `not_enqueued` | No run exists for the project. |

The `incomplete` reasons are: unresolved, stale or missing prompts; a missing
continuation; a job that belongs to another run. A finished parent hop that handed
off to a continuation is never reported as complete.

**Timeouts and continuation.** Background intent calls allow 10 seconds; request-style
classification (including queued prompt imports) keeps its 3-second limit. Each worker
captures one deadline and reserves time for publication, readback and handoff. Completed
successes and failures are checkpointed; deadline-deferred prompts resume without spending
failure retries. Failed classifications keep their existing intent tags. Temporary preflight
budget shortages use operational redelivery. Once the full inventory is known, insufficient
classification time fails with `RECLASSIFY_INSUFFICIENT_BUDGET` before model calls or new tag
writes rather than repeatedly redelivering work that cannot fit. Repeated preflight
shortages require checking the configured worker timeout and time spent before the hop;
redelivery does not increase that budget. An unexpected no-progress result while time
remains uses the normal operational redelivery policy, not another continuation job.

The 10-second setting changes the full classifier identity, not the prompt hash. Runs
recorded with the old 3-second settings are incompatible and cannot resume under the new
settings; use a new run id and the normal preflight procedure.

**What `resume` does:**

- Requires `--confirm-resume` and the two editing-window confirmations.
- Re-sends the id-only queue message `{ jobId, type }` of a stalled head job whose
  lease has expired. Recorded decisions are reused.
- Does not use the enqueue producer and needs no credential.
- Never starts a first job, and never restarts a failed or incomplete run.

For these jobs, use `resume`, not the DLQ `recover` command: the dedicated queue is not
auto-redriven.

**Failure handling:**

- **Publication never confirmed.** After five retries the run ends `INCOMPLETE`. Its
  staged tag writes stay in the project draft, and every later run is refused with
  `DRAFT_NOT_CLEAN`. To recover:
  1. Within the editing window, have the project published or the draft reverted
     through the normal project tools.
  2. Run `dry-run` again with a new `--run-id` and a new checkpoint.
- **Insufficient worker budget.** `RECLASSIFY_INSUFFICIENT_BUDGET` is a terminal job
  failure, not an incomplete classification result. Inspect the warning's stage and
  available/required budget: inventory reads or time consumed before classification
  admission can exhaust the window. Classifier exceptions produce completed null
  outcomes and use the bounded failure-retry path, not this no-progress error.
  Resolve the budget cause before starting a new approved run with a new run id,
  checkpoint and promise; `resume` does not restart failed runs. If an unpublished draft
  remains, follow the `DRAFT_NOT_CLEAN` publish/revert procedure above first. Earlier
  published chunks stay published.
- **Concurrent edits.** A prompt added, removed or re-texted outside the chunk being
  processed fails the run with `INVENTORY_DRIFT`. A prompt in that chunk whose text
  changes or that disappears is counted stale or missing, and the run ends `INCOMPLETE`.
  Chunks already published stay published; a new run re-verifies them.
  Other active prompt work in the same sub-workspace refuses the run with
  `RECLASSIFY_CONFLICTING_WORK`. Wait for the editing window, then start a new run id.
- **Non-intent tags.** Each write replaces a prompt's whole tag list with the tags read
  just before writing. A category or other tag edit made between that read and the write
  is overwritten. Keep the editing window exclusive for the whole run.
- **Read cost.** Every hop reads the complete published inventory up to three times:
  before choosing its chunk, before writing, and after publication. A run needs at least
  one hop per 200 prompts, so total reads grow with the square of the project size. A
  complete read stops at 100 pages of 200 prompts (20,000); a larger project fails the
  read instead of being processed in part. This is an inventory-read ceiling, not a
  guarantee that every smaller project fits the worker's runtime budget.
- **Split intent roots.** The command never repairs roots, and no repair is part of
  this procedure. The existing `intent_root_rename` backfill deletes based on an
  inventory that can be page-capped. Any root repair therefore needs:
  - an operator-reviewed run of that audited tool;
  - a verified complete inventory;
  - its own approval.
- **Rolling back.** The checkpoint keeps each prompt's previous intent ids. Restoring
  them requires fresh reads and a separately approved intent-only operation, and must
  not touch current non-intent tags. Never restore a full-tag snapshot. This command
  has no restore operation.

**Migration interaction.** Migration reconciliation keeps live intent values. Rerun
normalization for a project after a reconciliation or recovery that creates prompts
or changes their text. Category-only retags do not require it.

**Before the first live run,** do a read-only dev check that confirms two things the
strict inventory depends on:

- the meaning of the Semrush `by_tags` `total` field;
- that full 200-item pages behave as expected.

**Release note:** "Serenity prompt intent classification now treats requests to name,
list or identify providers as Commercial. Explanations stay Informational. Personal
recommendations and step-by-step instructions stay Task. Normalized projects carry
exactly one intent per prompt. Prompt-intent distributions, and surfaces that read
prompt intent, may change. Surfaces that read topic intent do not. Prompt text and
the five intent labels are unchanged, and legacy DRS reports keep their previous
classifier behavior."

## DRS market starter generation and recovery (LLMO-8700)

Market creation and starter generation have independent outcomes. With
`SERENITY_ASYNC_PROMPT_GEN=true`, generation requires the exact readiness value
`true` and `SERENITY_MARKET_JOBS_QUEUE_URL`; it never falls back to the generic
jobs queue. The API producer role and chained worker both need read access to the
readiness parameter. The worker alone invokes DRS. The synchronous path remains
unchanged when async generation is disabled.

Producer responses contain `promptGeneration` with one of these shapes:

| Status | Meaning |
|---|---|
| `provisioning` | A real `jobId` was accepted or reused; poll that job. |
| `blocked` | Admission did not start a job; `reason` and `retryable` explain why. |
| `completed` | Return the permanent receipt's saved result, including the actual published `promptCount`; no job ID is invented. |

Successful market creation stays successful when generation is blocked. A
malformed generation request is different: a session request that asks for async
generation with a promise token but without `x-promise-audience: semrush` is
rejected with 400 before the market is created, so the client can fix the request.
Generation requests and delivered starter batches are capped at forty prompts.
No recurring schedule is created.

For new-market creation with async `generatePrompts: true`, a SpaceCat session
must carry a fresh, isolated `x-promise-token` with `x-promise-audience: semrush`.
After the write authorization gate, the API exchanges it once for market
transport access and retains its typed rotation (including expiry and optional
token type) for the generation worker. It never forwards the spent incoming
promise or tries to mint from the SpaceCat session bearer. A default-audience
promise is rejected with 400 before market creation. Disabled async generation
and requests without generation retain their existing token-resolution behavior.

### Initial market on brand create

`POST /v2/orgs/{spaceCatId}/brands` with `semrushMarket` and `generatePrompts: true`
provisions the brand's first market and, with async generation enabled, enqueues its
starter generation. A caller authenticated with a SpaceCat session sends a fresh,
isolated promise token in `x-promise-token` together with `x-promise-audience: semrush`.
The API exchanges that promise exactly once: the access token serves provisioning and
the generation admission reads, and the rotated promise token is handed to the new
generation worker. It never mints a worker credential from the session bearer. A
promise without the Semrush audience is rejected with 400, and a failed exchange with
401, before anything is provisioned or saved. Without a promise token the caller must
be IMS-authenticated, and the producer mints the worker's token from that bearer as
before. When async generation is disabled or `generatePrompts` is false, provisioning
resolves the token itself and no worker is created. The generation is enqueued only
after the brand row and its project mapping are saved, so a failed brand write leaves
no queued worker or reserved starter operation behind. Additional markets are created
separately and are not covered by this handoff.

### Recover an existing market

Use an authorized SpaceCat session with positive LLMO configure access and a fresh,
isolated Semrush promise token. Send `x-promise-audience: semrush` and
`x-promise-token` to:

```http
POST /v2/orgs/{spaceCatId}/brands/{brandId}/serenity/markets/generation
Content-Type: application/json

{"market":"US","languageCode":"en"}
```

Only country and language are accepted in the body. The API resolves the live
market and independently verifies its untombstoned project mapping, owning
organization, linked site, site permission and URL identity. Caller-supplied
project/workspace IDs are rejected. Disabled async generation returns a blocked
outcome; provisioning returns 202, while blocked/completed outcomes return 200.
Poll real handles through
`GET .../serenity/markets/generation/jobs/{jobId}`.

The API exchanges the isolated token once for admission reads and forwards the
rotated token to a new worker. It must not mint a worker credential from the
SpaceCat session bearer. Live markets with unpublished updates are accepted.
Publication is project-wide: pending and concurrent edits on the verified target
project can become live along with starters. There is no starter-only publication
or revision fence.

Any recovery with no generated batch and no write attempt sets `requiresInitialInventory`
on its worker job; the permanent receipt is not changed. Before DRS, the worker verifies the bound project, confirms publication and reads
the complete published inventory. Only an empty inventory authorizes a first
recorded batch. Any existing prompts hold the operation with
`STARTER_HISTORY_UNCERTAIN`, even if they are manual prompts. A held recovery can
therefore already have published target-project drafts. Missing worker history
alone never authorizes generation; failed or unconfirmed publication cannot
establish an empty inventory.

One permanent `serenity-starter-operation` receipt has persisted
`expires_at = NULL`. Its resource binding includes the project ID, canonical geo
and language, workspace, organization, brand and site. It contains no promise
token. Bounded generation/write checkpoints and the confirmed result survive
ordinary worker expiry. Recovery conditionally replaces only missing or safely
fenced failed workers; a linked IN_PROGRESS worker can be explicitly redelivered
without changing its token or identity. Lost conditional-write acknowledgement
never grants ownership.

Recovery never repeats an uncertain prompt write. Candidate attribution requires
exact name, creator and creation time (to the second, because Semrush stores whole
seconds), with no duplicate published matches.
Without a write acknowledgement, recovery first publishes the bound project (the live
read omits drafts), then compares the published inventory with the candidates. A
recovery that then holds may already have published a partial write and other
pending drafts in that project.
After an acknowledged write, a nonempty confirmed subset completes with its actual
count; an empty readback remains retryable. Without a write acknowledgement,
missing matches remain `STARTER_WRITE_UNCERTAIN` until every candidate is confirmed.
Missing candidate identity also holds recovery. An empty published list is not
evidence that no draft exists. `STARTER_PROJECT_CHANGED` also holds the operation.
Review and reconcile these cases before retrying; do not delete the receipt,
recreate the market or blindly redrive a token-bearing message.

### Starter-generation status on markets

`GET .../serenity/markets` and `GET .../serenity/markets/{geoTargetId}/{languageCode}`
return `starterGeneration: { status, promptCount? }` on every market, derived from
the market's starter receipt (found by its deterministic id) and its worker job.
Create and update responses do not carry it.

| Receipt | Worker job (`metadata.workerJobId`) | `status` |
|---|---|---|
| none, market has no prompts | any | `none` |
| none, market `promptsCount` > 0 | any | `has_prompts` |
| `COMPLETED` | any, including expired | `completed` |
| `IN_PROGRESS` | `IN_PROGRESS`, not expired | `in_progress` |
| `IN_PROGRESS` | `FAILED` with `STARTER_HISTORY_UNCERTAIN` | `has_prompts` |
| `IN_PROGRESS`, no `writeAttempted`, market `promptsCount` > 0 | not live: `FAILED`, missing or expired | `has_prompts` |
| `IN_PROGRESS` | `FAILED` (any other code), missing or expired | `failed` |

`promptCount` is the receipt's saved count (`result.promptCount`, else
`metadata.writtenPromptCount`), only for `completed`. `has_prompts` uses the market's
listed `promptsCount`; no extra read. A receipt of another brand is ignored.
A run that never wrote anything on a market that already has prompts reports
`has_prompts` whatever its stop code; stops after a write attempt still report `failed`.
Starting generation again retries most `failed` runs; runs stopped on purpose (other
`STARTER_*` codes) stop again until reviewed.
The existing-prompts check covers attempts with no generated batch and no write. A saved
batch that never wrote shows `has_prompts` when the market has prompts (no action is
offered), but a direct recover call would still resume it. The receipt is written just before its
worker job, so a read in between can briefly report `failed`; the next read corrects it.
Clients should treat status values they do not know as no action.

The list does at most two batched `async_jobs` reads: receipts, then workers of
`IN_PROGRESS` receipts. If the read fails, the field is omitted.

### Deployment and evidence gates

Deploy the producer's exact-parameter IAM grant, API/worker and UI contracts before
separately authorized readiness enablement. IAM access alone does not enable the
consumer. Verify both API and chained-worker effective access, the dedicated
event-source mapping, live DRS execution and Semrush attribution metadata.
Local worker tests with stubbed DRS/IMS prove checkpoint/replay behavior, not those
live integration preconditions. Production enablement and customer recovery
require explicit operator approval.

## Guarded alias reconciliation planning (LLMO-8228)

`SERENITY_ALIAS_RECONCILIATION_PLAN_ENABLED` is environment-wide and **default off**;
only the literal `true` enables it. Keep it off until deployment owners verify
`SERENITY_MARKET_JOBS_QUEUE_URL`, the Semrush promise emitter/consumer provisioning,
and complete pagination envelopes in an authorized nonproduction environment.
There is no shared-queue fallback: verify the dedicated queue's
`visibility 960s > lease 930s > worker 900s` ordering and lease-aware DLQ recovery
before enablement. A read-only planner still holds the worker lease.
Server-minted credentials require IMS authentication and the configured
`IMS_PROMISE_SEMRUSH_EMITTER_*` pair. A forwarded `x-promise-token` must declare
`x-promise-audience: semrush`. Invalid prerequisites reject the PATCH before saving.
Pure preflight checks local header/auth/config prerequisites, not remote acceptance
of the IMS bearer or emitter credentials. The later token mint can still reject
credentials after the save. That produces the same truthful saved-brand 503 as a
dispatch failure, without a job ID; it is not a guarantee that blind retry helps.
Correct caller authentication or have the owner repair emitter credentials before
reloading the brand and requesting a fresh plan.

For an eligible PATCH that changes effective aliases on a sub-workspace brand, HTTP 200 means
the brand was saved and a durable **read-only** job was accepted, not synchronized.
The response includes `semrushSyncPending: true`, `semrushReconciliationJobId`,
and `semrushReconciliationMode: plan-only`. Poll the brand's
`GET .../serenity/prompts/jobs/{jobId}` route. Complete inventory produces
`status: FAILED`, `result.stage: BLOCKED`, `blockedBy: LLMO-8273`, and
`published: false`: the upstream draft-preservation/fencing/publication contract
still prevents all reconciliation writes. This expected outcome is informational,
not an operational error. Counts never include prompt text or credentials.
Public `error.code` values are lowerCamel tokens from `ERROR_CODES`, including
`reconciliationBlocked`, `reconciliationScanFailed`, `retryJob` and `needsReauth`.
Existing uppercase `RECONCILIATION_*`, `RETRY_JOB` and `NEEDS_REAUTH` codes remain
private worker/storage/log identities; no stored-row migration is required.
Before enablement, the observability owner must exclude only alias-plan
`RECONCILIATION_BLOCKED` outcomes from actionable failed-job counters/alerts,
while verifying that STALE, scope, scan, deadline and persistence failures remain
visible. Informational logging alone does not change external status-based alerts;
no live alert configuration is modified by this change.

The scheduled `StuckInProgressJobs` probe currently filters only
`serenity-generate-semrush-market` jobs, not alias plans. A polling projection
does not settle the durable row and is not stuck-job alert coverage. Before
enabling alias planning, the observability/on-call owner must provide and test
alias-specific durable IN_PROGRESS monitoring with a threshold strictly above
the 45-minute accepted lifetime plus 60-second grace (above 46 minutes), including
legacy rows and corrupt timing metadata. Do not assume the existing probe
provides that coverage; no deployed probe or metric threshold changes here.

Record named accountable owners and per-environment evidence in the release
record before enablement. The deployment/release owner verifies
`visibility 960s > lease 930s > worker 900s`, actual SQS visibility, configured
lease TTL, Lambda timeout/runtime hook and lease-aware DLQ recovery. The
observability/on-call owner verifies alias stuck-job monitoring, an actual alert
test, and the narrow `RECONCILIATION_BLOCKED` exclusion while other failures
remain actionable. Both owners and the human reviewer must sign off; missing
ownership or evidence keeps the producer gate off. These are deployment
preconditions, not runtime SQS-configuration checks.

The local canonical taxonomy is the closed `type` dimension in
`src/support/serenity/prompt-tags.js`: exactly one root with distinct `branded`
and `non-branded` children. Missing, ambiguous or additional values fail closed
as `RECONCILIATION_INVALID_TAXONOMY`; the planner must not create or repair tags.
This local contract is not evidence that every live project conforms. Include
taxonomy conformance in the authorized nonproduction inventory check.
Each project's type-tag IDs are project-local: never share one project's
taxonomy with another project in the workspace. Reads are fresh, strict and
cacheless; the scope/classification revision is rechecked after every project.
These checks and durable progress saves have linear per-project cost. Record
project-count/latency evidence before enablement rather than weakening scope
checks or assuming the runtime cap demonstrates acceptable scale.
Classification uses all configured aliases independently of market, so the
planner requires valid project/workspace identity, not a recognized geo target.
An absent optional prompt `tags` field means no current tags; malformed present
values still fail closed.

An actual alias change combined with URL, social-account, earned-content or
competitor fields is rejected with HTTP 400 before persistence or upstream
effects. Save these edits and actual primary-site switches separately. An
unchanged alias round-trip does not enqueue a plan or suppress ordinary
URL/competitor synchronization. Alias comparison uses the storage normalization
contract, not field presence; null/undefined collection values remain no-ops.
An actual post-save acceptance failure returns HTTP 503
`reconciliationNotAccepted`, `brandSaved: true`, and the canonical `brandId`,
without claiming a job ID. Reload the saved brand before retrying.
Scope, stale classification and incomplete inventory failures are terminal.
Positively identified transient failures retain the job/token for SQS redelivery.
Private, version-1 result checkpoints hold a cursor into the sorted project-ID
inventory, bound by a digest to the organization, brand, workspace, classification
revision and complete project-ID inventory. The cursor must agree with validated
aggregate counts. Checkpoints remain constant-size; public polling omits them.
Each redelivery revalidates scope/revision and enumerates the complete project
inventory before resuming. Corrupt/unsupported checkpoints or changed project
membership fail closed without resetting progress. Older partial results without
a checkpoint cannot safely resume; zero-count legacy initialization can.
Completed projects are not reread or double-counted; an interrupted project starts
again from page 1. A failed checkpoint save restores the last acknowledged result
before the runner's retry save. An ambiguous database response can cause a harmless
read-only rescan, not a write or double-count. This is per-project, not per-page,
resumability: a single project must still fit one attempt. Completed prompt
inventories are observations from their successful attempts, not a vendor-provided
point-in-time snapshot; this contract cannot authorize future repair writes.
Each planner attempt has its own fixed 14-minute work cap and a 60-second
settlement reserve. The accepted job has a 45-minute total lifetime, including
queue wait and retries; no fixed number of deliveries is guaranteed. Work also
stops 60 seconds before the accepted deadline and, when
`getRemainingTimeInMillis` is available, the Lambda deadline. Without that runtime
hook only the fixed/accepted bounds apply; verify runtime wiring before enablement.
Reaching the attempt/runtime work limit yields retryably while the accepted
lifetime still permits work; it does not reset or extend that lifetime.
Exhausting the accepted lifetime is terminal and incomplete, not BLOCKED.

After the total deadline plus a 60-second shutdown grace, an otherwise IN_PROGRESS
job polls as FAILED with `reconciliationDeadlineExceeded` and any partial plan's
stage becomes FAILED. This is a read-only polling projection, not a durable reaper:
the row can remain IN_PROGRESS after exhausted delivery. A late worker also
honors the accepted deadline. Legacy plans lacking private `deadlineAt` use their
immutable creation time plus 45 minutes, without a metadata backfill. Stored
terminal outcomes remain authoritative.
For an otherwise IN_PROGRESS owned plan, explicit invalid `deadlineAt` (including
null) or a legacy row without a parseable creation time polls HTTP 200 with
FAILED / `reconciliationInvalidScope`; any valid partial result has FAILED
stage. Metadata is not exposed and the row is not written. Missing deadline
metadata alone means legacy, not corruption. After acquiring the lease, the
runner rejects expired or corrupt plans before exchanging the promise token;
terminal persistence scrubs credentials before best-effort invalidation.
If that terminal save fails, the durable lease remains held until its 930-second
TTL expires; a late plan can therefore take roughly 15 minutes before a redelivery
can settle it. Polling can still project FAILED without settling the stored row.
Malformed stored result shapes or inconsistent counts also poll HTTP 200 with
FAILED, null result and `reconciliationScanFailed`, not an endless HTTP 500.
This projection logs a sanitized warning with `reason: invalidResult`; it neither
coerces corrupt counts into success nor changes durable status or credentials.

Before automatic repair writes upstream, LLMO-8273 needs a separate approved
runner deadline/lifecycle contract and durable, lease-fenced settlement/recovery
design covering token ownership, ambiguous saves, duplicate deliveries and
upstream write safety. Read-time projection is not a durable sweep and must not
be used as proof that abandoned write jobs were settled. No sweep or automatic
repair is implemented by this read-only slice.
An expired plan that is never delivered again retains its stored promise token
until the token's TTL expires. LLMO-8273 must decide whether the durable sweep
revokes those tokens; the read-only polling route does not revoke them.

An unchanged alias PATCH is not a fresh-plan retry operation. After a terminal
failure or failed dispatch, reload the current brand and repair the reported
prerequisite; this slice adds no terminal-job retry endpoint. Do not make dummy
alias edits to trigger a job. Only a real subsequent alias change accepts a new
plan; transient redelivery remains the existing job's retry mechanism. Do not increase
inventory limits or relax completeness checks to force a successful outcome.
For rollback, disable the producer gate and revert the guarded change if needed;
accepted jobs remain read-only. Disabling the gate restores legacy edits but does
not repair prior pending edits. A write repair requires verified clean drafts and
exclusive maintenance through the scoped operator runbook above.

OpenAPI sources are authoritative. Noncanonical `docs:build` hash-only churn in
`docs/index.html` is excluded according to the repository's documented exception.

## Architecture

User Elements calls forward the caller's IMS bearer token. S2S Elements calls
instead use Enterprise OAuth against the fixed `https://api.semrush.com` gateway
and forward rate limiting with an execution-local, OAuth-principal cooldown.
Forced-machine SEO snapshots and the ChatGPT Paid PROMPTS eligibility fallback use
the same provider; eligibility still tries Project Engine first when available.
The legacy URL Inspector bridge uses OAuth for S2S and IMS for humans,
preserving its DRS data-source fallback. Under organization-level `serenity_v2`,
mapped URL-to-prompts reads require an IMS user principal and never fall back to
DRS. The selector-free, confirmed non-Semrush path retains its existing S2S behavior.

Brand Claims response-feed GET (including `latest=true` date/run discovery) reads
element `ba1264b1-7386-4f84-bed7-ab76f0f8f2b8`. Interactive execution reads use the
existing user IMS token-resolution flow: session-JWT callers must supply
`x-promise-token`, which is exchanged for an upstream IMS token. Only S2S consumers
use Enterprise Styx OAuth. Missing or rejected user credentials never fall back to
machine credentials, and neither session JWTs nor S2S bearer tokens are forwarded
as user IMS tokens. GET and latest discovery explicitly require LLMO product
access and a valid entitlement through `hasAccess(organization, '', 'LLMO')`
before constructing the upstream transport; existing administrator
access rules remain in force. Human FREE_TRIAL callers without a trial identity
receive 403 rather than an unexpected error; S2S consumers still require the
organization entitlement but not a personal trial profile.
Organization/brand ownership, project validation, execution-row schema, filtering,
byte limits and pagination are unchanged by this authentication split.
HEAD still reads the shared prompt-usage freshness snapshot; it does not call
this element. Its refresh uses Enterprise OAuth; availability/count headers,
bodyless responses and no-store behavior are unchanged.
Snapshot/provider machine authentication does not bypass caller workspace
validation: session-JWT callers still need `x-promise-token` for v2
`latest=true&metadataOnly=true` reads; v1 snapshot-backed metadata does not require it.

The trial-identity and S2S bookkeeping changes are in shared `validateEntitlement`,
so they also apply to other product-gated callers, not just Brand Claims or LLMO.
Existing route-specific denial mappings remain in place. Existing administrator
and read-only-administrator read privileges remain unchanged, but do not bypass
the interactive IMS/promise-token requirement. Ownership and route capability
checks still apply, and no new write privilege is granted.

The service exchanges `SEMRUSH_ENTERPRISE_CLIENT_ID` and
`SEMRUSH_ENTERPRISE_CLIENT_SECRET` at
`POST https://api.semrush.com/apis/v4-raw/auth/v0/oauth2/access_token`, using a
form-encoded `client_credentials` grant with explicit scope
`enterprise.element-data.read`. These are separate Vault fields under
`dx_mysticat/<dev|stage|prod>/api-service`, never the PLG/gRPC `SEO_CLIENT_*` pair.
Data requests POST the existing **bare payload** to
`https://api.semrush.com/apis/v4-raw/entsol/pagemanager/v0/workspaces/{workspaceId}/products/ai/elements/{elementId}/data`
with `Authorization: Bearer <access_token>` (no `render_data` wrapper).
There is no API-key or PLG fallback. Missing credentials and data authorization
failures return 503; failed/invalid token exchanges return the existing 502
`elementsUpstreamError`. OAuth bodies/tokens/secrets are not logged or returned.
Exchange failures emit allowlisted diagnostics: stage/classification, upstream
HTTP status when available, fixed token endpoint and elapsed milliseconds,
alongside the existing secret-scrubbed request/org/brand correlation context.
Tokens are cached only within one transport/controller invocation, with concurrent
exchanges coalesced, credential rotation detection and expiry headroom for the
data-call timeout plus five seconds. This deliberately avoids a process-global
token cache and cross-invocation credential snapshots, so rotation needs no
shared cache invalidation. Concurrent callers share the first exchange's timeout cap
and each checks its remaining data-call budget after that exchange.
Token exchange is bounded to five seconds
and charged to the existing call timeout. Brand Claims retains its zero-retry
data policy and deployed 429/Retry-After response contract (including the legacy
`semrushAdminRateLimited` error name and message); the dedicated Claims GET path
does not use the general machine cooldown.
Enterprise data errors are handled from their headers without reading the body:
401/403 remain service-credential failures (503), and 429 retains Retry-After,
even when the body stalls or breaks. Attempt logs retain the upstream status,
Retry-After for 429, and allowlisted error names for request failures. Missing
credentials and upstream credential rejection return the same generic public 503;
configuration details and original upstream statuses stay server-side.
Ordinary human Elements keep their existing IMS authentication and retries.

The brand-to-project mapping lives in `brand_to_semrush_projects` in
mysticat-data-service; the organization's Semrush workspace comes from
`organizations.semrush_workspace_id`.

## Environment configuration

### Machine Elements backpressure

General machine Elements calls authenticated with Enterprise OAuth
forward 429 without transport retries. Valid Retry-After delta-seconds and
HTTP-date hints are forwarded unchanged; missing or invalid hints are omitted.
Vendor response bodies are not exposed. Claims HEAD responses remain bodyless.
IMS bearer calls retain their existing retry behavior and bypass cooldowns.

Standalone Elements routes expose the reusable `semrushAdminRateLimited` 429
contract, not just the Brand Claims response feed. Source Analysis, Sentiment
Analysis and Product Analysis retain their existing partial-result contracts:
an independent failed block is null and reported in `errors`, while successful
blocks survive. Product Analysis catalog resolution runs before the block reads;
admin throttling there returns 429 with the optional Retry-After intact, never
a misleading malformed-catalog 503. Existing best-effort enrichments and the
URL Inspector DRS fallback remain best-effort.

Each warm API Lambda environment stores a cooldown-expiry timestamp per fixed
Enterprise endpoint and OAuth client ID in the execution-local `deadlines` map in
[`admin-cooldown.js`](../src/support/elements/admin-cooldown.js).
During that interval it validates OAuth configuration and returns 429 locally with
the remaining Retry-After seconds, without exchanging a token or sending an Elements
data request. A cooldown established during token acquisition also prevents the
data request. A 429 without a usable hint establishes
a 30-second local cooldown; queued callers independently use exponential backoff.
Concurrent 429s can extend but never shorten the local deadline. Cold starts,
other Lambda environments and other services have independent state. This is
reactive backpressure, not a global rate guarantee. There is no database,
Terraform resource, activation flag, or application-defined requests/minute cap.

Configure both Enterprise OAuth credentials in API-service Vault before deployment.
The retired Elements key is not a fallback. Deployment/config cleanup and credential
revocation are separate operational work; response page sizes remain unchanged.

#### Client-attributed request logs

Every outbound Elements attempt (success, upstream error, timeout or network
failure), every local cooldown rejection and every caller cancellation emits one
JSON record prefixed
`Semrush Elements request`, with `event=semrush_elements_request`.

| Fields | Meaning |
|---|---|
| `clientId`, `consumerId`, `consumerName` | Verified S2S consumer identity, when available; never taken from claimed client-id headers. |
| `source` | Internal call site: `elements-controller`, `url-inspector-prompts-by-url`, `chatgpt-paid-eligibility`, or `serenity-seo`. Direct transports use `direct-elements-transport`. |
| `reportedSource`, `reportedTraceId` | Optional caller-supplied `x-spacecat-source` / `x-trace-id` hints. These are diagnostic claims, not authenticated identity or authorization. |
| `requestId`, `traceId`, `lambdaFunction` | API invocation, available server trace and execution function. |
| `route`, `requestMethod`, `spaceCatId`, `brandId`, `siteId` | Incoming route without query parameters and available tenant context. |
| `authMode`, `elementId`, `endpoint`, `method`, `attempt` | Credential class (`enterprise_oauth` / `ims_bearer`), upstream operation and attempt number. |
| `startedAt`, `durationMs`, `status`, `outcome`, `retryAfter` | Attempt timing, upstream status (null if no response), result and validated retry hint. `outcome` is one of `success`, `upstream_error`, `rate_limited`, `local_cooldown`, `timeout`, `request_error` or `cancelled` (the caller aborted; not an upstream failure). |
| `upstreamAttempted` | False for `local_cooldown` and for `cancelled` before an attempt started; true for actual outbound attempts. |
| `speculative` | Present (`true`) only on optional, cancellable requests, such as the early Stats-per-URL second page. Count started-but-unneeded speculative calls with `speculative=true outcome=cancelled upstreamAttempted=true`. |

Only bounded, allowlisted caller metadata is logged; credentials and recognizable
secret patterns are scrubbed. Raw headers, payloads, query strings and vendor
bodies are excluded. Existing endpoint/workspace redaction is preserved.
Noisy rejected traffic must not be mistaken for real vendor load: filter
`authMode=enterprise_oauth` and `upstreamAttempted=true` when counting machine Elements attempts.
Group by minute, `clientId`, `source`, `reportedSource` and `elementId` to identify
spikes; compare `rate_limited` against `local_cooldown` outcomes.

```spl
"Semrush Elements request"
| rex field=_raw "Semrush Elements request (?<semrush_json>\{.*\})"
| spath input=semrush_json
| search event=semrush_elements_request authMode=admin_key upstreamAttempted=true
| fillnull value=unknown clientId source reportedSource
| bin _time span=1m
| stats count AS attempts count(eval(status=429)) AS throttled BY _time clientId source reportedSource
```

`SEMRUSH_PROJECTS_BASE_URL` is **required at runtime** — Lambda fails at first request if it is unset. The server-side intent classifier (serenity-docs#32) adds one optional override.

| Variable | Required | Source | Purpose |
|---|---|---|---|
| `SEMRUSH_PROJECTS_BASE_URL` | yes (no source default) | Vault `dx_mysticat/<env>/api-service`; locally `.env` | Upstream host for the Semrush AIO REST API. Must be `https://…`. Trailing slashes are stripped. Per-environment value so the production target can differ from the hackathon host without a code change. |
| `PROMPT_INTENT_CLASSIFICATION_DEPLOYMENT_NAME` | no (falls back to `AZURE_OPEN_AI_API_DEPLOYMENT_NAME`) | Vault `dx_mysticat/<env>/api-service`; locally `.env` | Classifier-scoped Azure OpenAI deployment (model) name for server-side prompt-intent classification (serenity-docs#32). Takes precedence over the shared `AZURE_OPEN_AI_API_DEPLOYMENT_NAME` other Azure consumers use (e.g. `org-detector`), so intent classification can target a different model without affecting them. Unset ⇒ shared deployment; behavior unchanged until explicitly configured. |
| `SERENITY_TARGETED_CREATE_LOOKUP` | no (**default ON**) | Vault `dx_mysticat/<env>/api-service`; locally `.env` | Kill-switch for the create/upsert-path existing-prompt dedup strategy. See the subsection below. |
| `PROMPT_GENERATION_RECONCILIATION_ENABLED` | no (**default OFF**) | Vault `dx_mysticat/<env>/api-service`; locally `.env` | Enables atomic generated-prompt writes and reconciliation environment-wide. When disabled, only brands in the explicit canary allowlist may send generation envelopes; every other brand is rejected without writes. `expired` prompts remain hidden independently of these rollout controls. |
| `PROMPT_GENERATION_RECONCILIATION_BRAND_ALLOWLIST` | no (**default empty**) | Vault `dx_mysticat/<env>/api-service`; locally `.env` | Per-brand canary used only while `PROMPT_GENERATION_RECONCILIATION_ENABLED` is off: an exact comma-separated list of brand UUIDs (surrounding whitespace and letter case ignored) whose route `brandId` may send generation envelopes. The brand comes from the request path, never the body, and must be the brand UUID, not its name. Any blank, wildcard, partial or otherwise malformed entry disables the whole list. Unlisted brands keep the `503` before organization or prompt-storage access. It grants no capability, organization access or brand ownership, and does not bypass idempotency or `PROMPT_GENERATION_MAX_EXPIRE_FRACTION`. When the global switch is on, every brand is enabled for writes; the list still controls the onboarding_plg read adapter below. See [Brand canary](#brand-canary-for-generation-writes-and-the-onboarding_plg-listing). |
| `PROMPT_GENERATION_MAX_EXPIRE_FRACTION` | no (**default `0.9`**) | Vault `dx_mysticat/<env>/api-service`; locally `.env` | Refuses a reconciliation that would expire more than this fraction of the brand's current `active`/`pending` prompt library. Must be greater than 0 and at most 1. |
| `DRS_EXPLICIT_BRAND_SCHEDULES` | no (**default OFF**) | Vault `dx_mysticat/<env>/api-service`; locally `.env` | When `true` (case-insensitive, surrounding whitespace ignored), no-selector PAID prompt-suggestion calls select the active primary brand and validate it through the existing execution-target guard before sending `brand_id`. Unset or any other value retains legacy no-selector requests. Explicit operator/activation selectors are always preserved, independent of this flag; legacy trial one-shots are unchanged. Shared/linked and explicit-trial restrictions remain. Enable dev first only after deployed DRS compatibility and human/live qualification; client `1.18.0` does not send the separate strict `target_contract` opt-in. Roll back automatic selection by unsetting the flag in Vault, running the secrets update step (see [Vault writes](#vault-writes-dev--stage--prod)), and waiting for Lambda cold starts; a Vault edit alone does not reload warm environments or cancel accepted jobs. |

### Generated-prompt reconciliation rollout and incident response

Deploy in dependency order: data-service schema and fenced generation function, api-service with
`PROMPT_GENERATION_RECONCILIATION_ENABLED=false`, then the DRS caller. Enable the DRS and
api-service flags in dev, stage, and prod in that order, after provisioning the DRS consumer with
`promptGeneration:write`. Both flags are environment-wide rather than per-brand canaries: the
release owner must serialize a documented set of controlled complete-source jobs during each
environment's observation window. To exercise one brand without enabling the whole environment,
use the [brand canary](#brand-canary-for-generation-writes-and-the-onboarding_plg-listing). Before rollout, record the release owner, operational approver,
on-call responder, selected brands/sources, and observation duration in the change record. Do not
enable the next environment until the current gate has zero unexpected
`StalePromptGenerationRejected` or `PromptGenerationReconciliationRefused` events and the sampled
prompt libraries match the source outputs.

#### Brand canary for generation writes and the onboarding_plg listing

Leave `PROMPT_GENERATION_RECONCILIATION_ENABLED` off and set
`PROMPT_GENERATION_RECONCILIATION_BRAND_ALLOWLIST` to the selected brand's UUID. This has two
effects, both limited to the listed brands:

- **Writes:** `POST /v2/orgs/{spaceCatId}/brands/{brandId}/prompts` accepts generation envelopes
  for that brand. Every other brand still gets the `503`. This narrows the API side only, so the
  caller must also be restricted to the same brand.
- **Prompt listing (UI):** an unfiltered `GET /v2/orgs/{spaceCatId}/brands/{brandId}/prompts`
  decides whether to show DRS `base_url` or Mystique `base_url_mystique` prompts from that brand's
  own `mystique_onboarding_plg_data_source_enabled` row, keyed by the brand UUID. Set it with the
  existing `PUT /organizations/{organizationId}/feature-flags/LLMO/mystique_onboarding_plg_data_source_enabled?brandId={brandUuid}`.
  A brand-UUID `false` keeps DRS even when the organization row is `true`. Without a brand-UUID
  row, a brand with a primary site falls back to the primary-site-keyed row and then the organization
  row. Without either its own flag row or a primary site, the brand stays on DRS even when the
  organization row is `true`. An explicit `source` filter is never overridden, and a flag read
  failure still shows DRS.

Unlisted brands keep the primary-site-keyed resolution exactly, even if they have a brand-UUID
row, and the global switch does not turn this read adapter on. The admin-visible
`GET /sites/{siteId}/llmo/base-url/data-source-status` endpoint is unchanged: it stays keyed by the site, not the brand.
Leave the organization row untouched during a canary.

To roll back the listing, call
`DELETE /organizations/{organizationId}/feature-flags/LLMO/mystique_onboarding_plg_data_source_enabled?brandId={brandUuid}`,
which sets the brand-UUID row to `false`; a `PUT` always enables it, regardless of its body.
Removing the brand from the allowlist also returns its listing to the site-keyed resolution, but
stops its generation writes at the same time. Keep the brand listed until the writer has stopped
and its row is `false`, then clear the allowlist.

An HTTP `409` generation response means either the fraction guard refused the expiry or the durable
job token was older than the latest successful generation. In both cases the atomic transaction
leaves prompts and the generation ledger unchanged. Identify the batch from `org`, `brand`,
`source`, `run_id`, and `generation_started_at`. Do not raise the fraction until the generated
current set is confirmed. Logs contain identifiers and counts only, never prompt text. The API
rejects a `generationStartedAt` more than 5 minutes in the future with HTTP `400`, so caller clock
skew cannot advance the fence past later legitimate runs. `wrpc_apply_prompt_generation` itself
only rejects values more than 1 day ahead (SQLSTATE `22023`), so a `postgrest_writer` caller that
bypasses the API can still move the fence up to 1 day ahead. Route every generation write through
the API.

To stop further generation writes, disable the DRS flag first, wait for in-flight jobs to finish,
then set `PROMPT_GENERATION_RECONCILIATION_ENABLED=false` in api-service and clear
`PROMPT_GENERATION_RECONCILIATION_BRAND_ALLOWLIST`. The API rejects any
remaining generation envelopes without mutation. Default reads and region-removal checks continue
to exclude `expired` prompts, so the kill switch never re-exposes superseded content.

To roll back a confirmed bad batch, restore only its expired AI prompts using the logged dimensions:

```sql
UPDATE public.prompts
SET status = 'active',
    updated_by = '<operator>'
WHERE organization_id = '<organization-uuid>'
  AND brand_id = '<brand-uuid>'
  AND source_canonical = '<canonical-source>'
  AND generation_id = '<run-uuid>'
  AND origin = 'ai'
  AND status = 'expired';
```

Run and review the matching `SELECT count(*)` before the update. `deleted`, `ignored`, human, and
other-source prompts are outside both reconciliation and rollback. This rollback only reactivates
rows removed by that reconciliation run; it does not restore historical prompt text, regions,
category, topic, intent, or other mutable values changed by an upsert in the same generation.
The durable fence in `public.prompt_generation_ledger` remains at the applied generation by design.
Do not delete or rewind that row: a prior job token must remain stale. Submit a new complete-source
job with a new durable generation tuple after verifying the restored library.

To reconcile a pre-existing backlog safely, rerun the owning source pipeline with a confirmed
complete output set and a new generation ID after the flags are enabled. Do not bulk-expire rows
with ad hoc SQL: reconciliation depends on seeing the source's complete current set, applies the
fraction guard atomically, and records the run ID needed for incident recovery.

### Create-path dedup kill-switch (`SERENITY_TARGETED_CREATE_LOOKUP`)

Prompt create/upsert (`POST /v2/orgs/:id/brands/:id/serenity/prompts`, flat and sub-workspace) must decide, per input, whether a prompt already exists so it upserts (reactivates / replaces tags) instead of re-creating — a re-create folds into the upstream `existing_count` but still attaches the given tags, silently stacking a tag on the live prompt.

- **ON (default; unset, empty, or any value other than the literal `'false'`):** the dedup index is built with a **per-input `search` lookup** — one `by_tags` call per distinct input text. Cost scales with the *input*, not the brand's corpus, so large-corpus brands (e.g. Adobe Helpx, ~38k prompts) no longer time out at the Fastly edge.
- **`'false'`:** falls back to a **bounded-concurrency, capped corpus walk** (`MAX_PROMPT_INDEX_PAGES` pages at `BULK_CREATE_CONCURRENCY`). This is a corrected walk — never the pre-fix serial-unbounded walk — so a flag flip is a safe revert, not a return to the incident.

The flag is read **per request** from `context.env`, so it is a per-brand canary / instant-rollback lever: enable/verify on one brand before widening (see the per-brand rollout guidance for the activation flag below). **Observability:** the create-completed log line carries `targetedLookup` (which path ran) and `upstreamCallCount` (per-request `by_tags` calls) — watch both when canarying or rolling back. This is a temporary kill-switch; it (and the fallback walk) are slated for removal after a soak with `targetedLookup=true` across brands and zero degradation alerts.

### Vault writes (dev / stage / prod)

```bash
export VAULT_ADDR=https://vault-amer.adobe.net
vault login -method=oidc   # opens browser

# value used for all three today; production target host may differ later
vault kv patch dx_mysticat/dev/api-service \
  SEMRUSH_PROJECTS_BASE_URL=https://www.semrush.com
vault kv patch dx_mysticat/stage/api-service \
  SEMRUSH_PROJECTS_BASE_URL=https://www.semrush.com
vault kv patch dx_mysticat/prod/api-service \
  SEMRUSH_PROJECTS_BASE_URL=https://www.semrush.com

# verify (must export VAULT_ADDR — the CLI default is 127.0.0.1:8200)
export VAULT_ADDR=https://vault-amer.adobe.net
for ENV in dev stage prod; do
  echo "--- $ENV ---"
  vault kv get -field=SEMRUSH_PROJECTS_BASE_URL dx_mysticat/$ENV/api-service
done
```

The next `hedy --aws-update-secrets` deploy step ships the value through AWS Secrets Manager at `/helix-deploy/spacecat-services/api-service/latest`; the Lambda's `secrets` middleware then injects it into `context.env` on every cold start.

The IMS forwarding pipeline:

1. Caller hits `/v2/orgs/:spaceCatId/brands/:brandId/serenity/...` with `Authorization: Bearer <ims_user_token>`.
2. The existing `authWrapper` middleware in `src/index.js` validates the IMS token (caller identity, IMS org membership).
3. `SerenityController` calls `getImsUserToken(context)` from `src/support/utils.js` to extract the raw token, then builds a per-request `createSerenityTransport({ env, imsToken })` instance from `src/support/serenity/rest-transport.js`.
4. Every Project Engine operation, including `POST .../aio/publish` and `GET .../aio/publish/status`, forwards the resolved IMS access token to the external gateway as `Authorization: Bearer ${imsToken}`. The standalone publish calls send no body, `Content-Type`, cookie, or `Auth-Data-Jwt`; both send `Accept: application/json`.

If the caller omits the bearer, the controller returns `400 Missing Authorization header` before touching Semrush.

## Workspace resolution

Each request resolves the Semrush workspace from `organizations.semrush_workspace_id` for the `spaceCatId` path param:

```
src/support/serenity/workspace-resolver.js -> Organization.findById(spaceCatId).getSemrushWorkspaceId()
```

The resolver has a 5-minute in-memory LRU keyed by `spaceCatId` (including null workspaces, so non-onboarded orgs don't pay a DB round-trip on every call). If the org has no workspace set, the controller returns `404 Organization has no semrush_workspace_id`.

### Binding a workspace to an org

Use the existing admin `PATCH /organizations/:id`:

```bash
curl -X PATCH "${API_BASE}/organizations/${ORG_ID}" \
  -H "x-api-key: ${SPACECAT_ADMIN_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"semrushWorkspaceId": "22222222-3333-4444-5555-666666666666"}'
```

The new workspace flows into the resolver cache on the next call.

## Serenity activation flag (per-brand rollout switch)

Binding a `semrush_workspace_id` no longer activates serenity by itself. The
whole `/serenity/*` surface is additionally gated on a **feature flag resolved per
brand**, so the rollout can be decoupled from provisioning: an org (and its
brands) can have their `semrush_workspace_id` backfilled ahead of time while the
customer UI keeps reading the normal backend data, until the flag is flipped on.

**Flag identity and resolution.** A `feature_flags` row keyed `(organization_id,
product='LLMO', flag_name='serenity')` with **no `brand_id`** is the
organization's value; a row naming a brand **overrides** it for that brand alone:

```
resolve(org, brand) := brand's own row, else the organization's row, else OFF
```

The brand row is an override, not a second condition ANDed with the
organization's, so a brand is active under an organization that is not — which is
what every migration wave before the last one looks like, and why the
organization's row is the last step of a rollout rather than the first. A brand
row of `false` conversely holds one brand back from an organization that is on.
An organization with one org-level row and no brand rows resolves identically for
every brand it owns, so a customer that migrated in one step behaves exactly as
before.

- **Central predicate:** `isSerenityActiveForBrand(ctx, spaceCatId, brandUuid,
  log)` in `src/support/serenity/serenity-active.js` — the single source of truth,
  reused by every gate below. Default **OFF**: a missing row, a `false` row, an
  unavailable PostgREST client, or a transient read error all resolve to inactive.
- **`isSerenityActiveForOrg(ctx, spaceCatId, log)`** answers for the organization's
  own row only, ignoring overrides. It has exactly one caller — brand creation,
  which has no brand to resolve against. Anything acting on an existing brand must
  use the per-brand predicate, or it applies one answer to every brand in the org.
- **Caching.** One cache entry per `(org, flag)` holds *both* scopes — the org row
  and every brand override — so a single query answers for the organization and
  for any of its brands, and the two views cannot disagree within a request. The
  positive TTL is the short `BRAND_CACHE_TTL_MS` (10s), not the workspace
  resolver's 5 minutes: a brand's value flips mid-rollout and the cache is
  process-local, so a flip on one container leaves siblings serving the old answer
  until their own entry expires.
- **Effective gate = resolved flag AND workspace.** The controller's `authorize`
  rejects the serenity surface with `404 Serenity is not active for this brand`;
  the existing workspace resolution supplies the "AND a Semrush workspace
  resolves" half. So serenity is served only when **both** the brand resolves on
  **and** a workspace resolves for it.

This also closes a rollout hole: flipping an org on with unbound brands used to
resolve each of them to `mode: 'flat'` against the org parent, so the UI rendered
a brand with **zero markets** instead of falling back to its legacy data. An
unreleased brand now 404s the serenity surface, which the UI already handles as
"no serenity here".

Flip the **organization's** row with the admin feature-flags endpoint:

```bash
# Activate serenity for an org (every brand with no override of its own)
curl -X PUT "${API_BASE}/organizations/${ORG_ID}/feature-flags/llmo/serenity" \
  -H "x-api-key: ${SPACECAT_ADMIN_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"value": true}'

# Deactivate (org falls back to the normal backend data)
curl -X DELETE "${API_BASE}/organizations/${ORG_ID}/feature-flags/llmo/serenity" \
  -H "x-api-key: ${SPACECAT_ADMIN_KEY}"
```

That endpoint writes and reads the **organization's** row only; it neither creates
nor reports brand overrides, so its response keeps describing the org's own state.
Brand override rows are written by the wave-execution migration CLI in
`mysticat-data-service`, which is what releases a brand as part of a wave.

The org-level catalogue routes (`GET /serenity/models`, `GET /serenity/languages`,
without `:brandId`) are intentionally **not** gated — the add-brand wizard needs
them before a workspace (or the flag) exists.

### The flag also gates the serenity-adjusted brand endpoints

The same helpers gate the Semrush **side-effects** on the v2 brand endpoints
(`src/controllers/brands.js`), so an inactive brand operates as plain backend CRUD:

- `POST /v2/orgs/:org/brands` — **Semrush mode is decided by the ORGANIZATION's
  serenity row, not the request body** (LLMO-6405), and stays org-level because a
  create has no brand to resolve against. In a serenity-active org every brand
  create is a Semrush create: it provisions the brand's sub-workspace — a **bare**
  sub-workspace when no market is supplied (markets are added later from the
  Markets tab), or the initial project when a `semrushMarket` is supplied. While
  the org's row is **off**, a create that carries a `semrushMarket` or
  `generatePrompts: true` is rejected with `403 Serenity is not active for this
  organization`; a plain (flat) create — including a bare `generatePrompts: false`
  — is unaffected. A brand created in an active org needs no override row of its
  own: with none, it inherits the org's value, which is the intent.
- `PATCH /v2/orgs/:org/brands/:brandId` — resolved **per brand**. An edit that
  would **re-sync to Semrush** (URL / social / earned-content / competitor / alias
  change on a brand that has a `semrush_sub_workspace_id`) is rejected `403
  Serenity is not active for this brand` while that brand is inactive, before the
  row is written. This is what lets one org hold a released brand and an
  unreleased one at once: the unreleased brand keeps its editable classic UI while
  its released sibling is locked. The same edit on a brand that was never migrated
  (no sub-workspace) is a normal backend update.
- The post-commit Semrush re-sync keys on `semrushSubWorkspaceId`. It needs no
  serenity check of its own — the gate above already rejects an inactive bound
  brand on exactly the same set of touched fields, so a provisioned-but-unreleased
  brand can never reach it.
- Every brand payload — the list, the by-id and by-site reads, and the create,
  update and status-transition responses — exposes the resolved state so no
  consumer re-implements the rule: `serenityActive` (boolean) and
  `serenityActivatedAt` (the resolved row's `updated_at`, null while inactive),
  alongside the unchanged `semrushSubWorkspaceId` / `pendingSemrushProvisioning`
  mirrors. Read `serenityActive` per brand — a mid-migration org returns both
  answers in one list. The handler returning the payload derives the fields from
  one flag read per response, so the brand readers stay free of that query and the
  internal callers which never surface these fields do not pay for it; on a write
  handler the read is issued before the write, so a flag-read fault cannot turn an
  edit that already committed into a 500.
- `DELETE` and status-transition have no Semrush side-effect, so they are
  ungated.

### The brand-presence surface and the access probe

`src/controllers/elements.js` gates both of its authorizers on the same per-brand
predicate. `authorizeBrandSubWorkspace` already required sub-workspace mode;
`authorizeOrg` was the gap — it falls back to the org **parent** workspace when a
brand has no binding, so the brand-presence reads and the workspace-access probe
(`GET …/serenity/brand-presence/access`) would have answered for the organization
instead of for an unmigrated brand.

### Prompt execution details

`GET /v2/orgs/{spaceCatId}/brands/{brandId}/serenity/prompts/executions` returns one prompt
and its execution rows with complete responses, citation/mention flags, canonical model codes,
runs and sentiment. It requires `startDate`, `endDate`, exact `promptText` and one owned
Semrush `projectId`. Optional `model` (alias `platform`; `model` wins when both are sent)
takes one model code, a UI platform alias, a comma-separated list of them, or `all`; omission
or `all` anywhere in the list includes all models, and a well-formed code outside the local
catalog is forwarded unchanged rather than replaced by `search-gpt`.
Same-day queries are allowed; the difference between dates cannot exceed 56 days.

`GET .../serenity/brand-presence/prompt-rankings` validates its `platform` parameter with the
same vocabulary and the same 400 rule (LLMO-9185), and also rejects a list of more than 12
distinct models after alias translation (`PROMPT_RANKINGS_MAX_SELECTED_MODELS`, the catalog size),
because it reads one upstream call per model; see
[the Elements API reference](./elements/semrush-elements-api-reference.md#brand-presence-granularity-total-responses-and-prompt-rankings).

The route uses the active brand's dedicated sub-workspace and
non-deleted project ownership. It never falls back to an unscoped query, truncates responses
or deduplicates executions. See the
[element reference](./semrush-element-id-reference/0977f004-479d-4c0d-acea-23394e2ff5c3.md)
for payload/response mappings, a cURL example, limits and pending live verification.

### Prompt owned citations

`GET /v2/orgs/{spaceCatId}/brands/{brandId}/serenity/prompts/owned-citations`
uses the same required query parameters, 56-day date-difference cap, optional
model selection, brand sub-workspace authorization and project-ownership checks
as prompt executions. It fetches the dedicated owned-citations element rather
than classifying generic prompt sources locally.

The response is `{ prompt, "owned-citations": [{ category, domain, stability,
times_cited, url }] }`. Omit `model` for all models. Empty results return an empty
list; malformed upstream data fails with a sanitized 502.
See the [element reference](./semrush-element-id-reference/d9bf0ac6-24f9-4d98-a809-c0156d6636c0.md).

### Prompt third-party citations

`GET /v2/orgs/{spaceCatId}/brands/{brandId}/serenity/prompts/third-party-citations`
accepts the same required `startDate`, `endDate`, `promptText`, `projectId` and
optional `model` as owned citations. It enforces the same 56-day date-difference
cap, active brand sub-workspace, non-deleted project ownership, and interactive/S2S
authorization. Omit `model` for all models.

The dedicated third-party element determines classification. The response is
`{ prompt, "third-party-citations": [{ category, domain, stability, times_cited, url }] }`.
Empty arrays are valid; malformed upstream data returns a sanitized 502 rather than
partial results.
See the [element reference](./semrush-element-id-reference/d20ff7a8-a83a-483f-9adb-c86d26126987.md).

## Migration-window flag (`LLMO/serenity_ui`)

A second org-wide flag, `feature_flags` row keyed `(organization_id,
product='LLMO', flag_name='serenity_ui')`, marks an org as **past** the Semrush
migration. The name is snake_case because it has to be: `feature_flags` carries
`CHECK (flag_name ~ '^[a-z][a-z0-9_]*$')`, so a hyphenated variant cannot be
stored and any client matching on a hyphenated name never matches. The frontend
reads it from `GET /organizations/:id/feature-flags/llmo` to pin the org to the
Serenity UI and hide the classic/Serenity switcher; the backend reads it via
`isSerenityUiActiveForOrg(ctx, spaceCatId, log)` in
`src/support/serenity/serenity-active.js` (same cache and TTLs as the activation
flag, default **OFF**).

Backend meaning: **whether a Semrush failure on a brand edit is reported or
absorbed.**

During the migration an org's LLMO users may have no Semrush user record at all.
Semrush binds the forwarded IMS token to a Semrush user before executing, so for
those users it answers 4xx on every call, permanently — no retry the caller can
make will clear it, and JIT provisioning from IMS claims was declined. Reporting
that on a brand edit would tell the customer their edit failed when the row did
persist. So `PATCH /v2/orgs/:org/brands/:brandId` absorbs it: the pre-write
self-referential-competitor guard degrades to a brand-URL-only reserved set, and
the post-commit re-sync returns `200 { semrushSyncPending: true }`.

An org on the Serenity UI is past that window — its users are provisioned in
Semrush — so a failure there is a real fault, not migration noise. With the flag
on, both call sites propagate instead: the guard failure rejects the write before
the row is touched, and a re-sync failure maps through `createErrorResponse` to
401/403 (upstream authorization) or 502 (everything else). The row stays
committed either way; the flag decides whether the divergence is reported.

The combined contract, given the activation flag is on (it gates the route
entirely — see above):

| `LLMO/serenity` | `LLMO/serenity_ui` | Semrush failure on a brand edit |
| --- | --- | --- |
| on | off | absorbed — `200` with `semrushSyncPending: true` |
| on | on | reported — `401` / `403` / `502` |

Both classes are logged either way, at `warn` with `permanent: true` for 401/403
and at `error` otherwise, under `serenity: brand-edit Semrush re-sync failed
after row commit`. Enumerate drifted brands in Splunk (`index=dx_aem_engineering
sourcetype=dx_aem_sites_spacecat_backend_prod service=api-service`), or in CloudWatch
Logs Insights on the api-service prod Lambda log group.

Flip it with the same admin endpoint as the activation flag:

```bash
# Stop absorbing Semrush failures for an org (org is fully migrated)
curl -X PUT "${API_BASE}/organizations/${ORG_ID}/feature-flags/llmo/serenity_ui" \
  -H "x-api-key: ${SPACECAT_ADMIN_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"value": true}'

# Back to absorbing (org still has unprovisioned Semrush users)
curl -X DELETE "${API_BASE}/organizations/${ORG_ID}/feature-flags/llmo/serenity_ui" \
  -H "x-api-key: ${SPACECAT_ADMIN_KEY}"
```

## Multi-dimension custom tags (`LLMO/serenity_tag_multi_dimension`)

One brand-level `feature_flags` row (`product='LLMO'`,
`flag_name='serenity_tag_multi_dimension'`, resolved brand-override-first like
`LLMO/serenity`) governs the whole multi-dimension custom-tag capability:

- **arbitrary-depth `tag` authoring** — `POST /serenity/tags` and
  `PATCH /serenity/tags/:tagId` beyond the legacy depth-2/depth-3 boundary;
- **cross-level tag search** — `GET /serenity/tags/search`.

It replaces the two flags that shipped earlier (`serenity_unbounded_tag_authoring`
and `serenity_tag_search`). They were merged because they cannot be rolled out
independently: deep authoring without search lets a customer create tags they
cannot find again, and search without deep authoring pays for a complete-tree
walk over a taxonomy that is still depth-capped. **Neither old name is read any
more** — rows carrying them have no effect, so a brand/org already enrolled must
be re-enrolled on the new name (and the stale rows deleted). That re-enrolment is
a required **pre-deploy** step, not a manual follow-up: see "Pre-deploy migration
off the two retired flags" below for the script and the exact commands.

Default **OFF**: an absent or unreadable flag keeps the legacy authoring depth
limits (a deeper create/re-parent returns `400 invalidRequest`) and keeps search
unavailable (`404`). The gate is authoring-and-search only — existing deeper
tags stay readable, searchable once search is on, assignable to prompts, and are
never removed by turning the flag off. Baseline `LLMO/serenity` gating is
unchanged and still decides whether the `/serenity/*` surface is served at all.

The environment-wide `SERENITY_TAG_SEARCH_DISABLED=true` kill switch is
**independent** of this flag and disables the search endpoint alone
(`503 tagSearchUnavailable`); it never disables deep authoring.

| `LLMO/serenity_tag_multi_dimension` | `SERENITY_TAG_SEARCH_DISABLED` | deep authoring | `GET /serenity/tags/search` |
| --- | --- | --- | --- |
| off / absent | any | `400 invalidRequest` beyond depth 2/3 | `404` (not active for brand) |
| on | unset / `false` | allowed at any depth | served |
| on | `true` | allowed at any depth | `503 tagSearchUnavailable` |

Flip it with the same admin endpoint as the other LLMO flags. That endpoint
writes the organization's own row — the default for every brand with no
override of its own; a brand-scoped override row is written directly to
`feature_flags` (`brand_id` set), exactly as for `LLMO/serenity`:

```bash
# Enrol an org in multi-dimension custom tags (deep authoring + search)
curl -X PUT "${API_BASE}/organizations/${ORG_ID}/feature-flags/llmo/serenity_tag_multi_dimension" \
  -H "x-api-key: ${SPACECAT_ADMIN_KEY}" \
  -H "Content-Type: application/json" \
  -d '{"value": true}'

# Back out (existing deep tags are preserved and stay readable/assignable)
curl -X DELETE "${API_BASE}/organizations/${ORG_ID}/feature-flags/llmo/serenity_tag_multi_dimension" \
  -H "x-api-key: ${SPACECAT_ADMIN_KEY}"
```

### Project workspace resolution

Serenity project operations require a non-root workspace for every organization.
The organization's root is only hierarchy, administration and provisioning context.
There is no root fallback or environment switch that enables root-level projects.

V1 uses the brand's `semrush_sub_workspace_id`; a missing binding returns
`409 semrushProvisioningIncomplete`. V1 activation and deactivation retain their
unprovisioned lifecycle handling without using the root as a project target.

The organization-only `LLMO/serenity_v2` flag selects project-mapping resolution.
Brand-scoped rows do not select this model. V2 resolves a live
`brand_to_semrush_projects.semrush_workspace_id`, using existing project/locale
selectors where available. Missing or ambiguous targets fail closed. No public
workspace selector is introduced, and the brand binding is not a v2 fallback.
V2 workspaces may be shared across brands; live project mappings, not workspace
exclusivity, isolate brand operations. Reads, queued imports and market generation
resolve locale selectors through the brand's mapped project inventory.
The target must belong to the bound root's workspace tree and be reachable by
the caller before project operations. V2 calls without IMS tree/role proof are
refused rather than using admin Elements credentials.

New v2 market mappings atomically persist project and validated workspace identity
before configuration, generation or publication. The producer-owned
`semrush_workspace_id` column and its live-row backfill must deploy first; this
service does not create that column. V1 mapping writes are unchanged.
Queued work snapshots the organization and model at enqueue and revalidates
ownership, workspace and model before upstream execution. Missing snapshots or
changed identities fail closed.
Ordinary dependency 503 errors use the existing retryable-job contract rather than
failing the receipt or deleting its token. Prompt-import workspace checks run inside
the bounded import retry; leased jobs release their lease before SQS retry.

### Pre-deploy migration off the two retired flags

**The deploy that ships the merged flag makes every `serenity_unbounded_tag_authoring`
and `serenity_tag_search` row inert**, at org scope and at brand scope alike, so
every org/brand already enrolled loses deep authoring and search unless its
enrollment is carried forward first. `scripts/serenity-tag-flag-migration.mjs` is
that step. It **previews by default and writes nothing** without `--apply`.

Mapping — OR over the **resolved** value of each old flag, per scope:

```
serenity_tag_multi_dimension(scope) := resolve(serenity_unbounded_tag_authoring, scope)
                                    OR resolve(serenity_tag_search, scope)
```

where `resolve` is the brand-override-first rule above (brand row, else org row,
else OFF). Resolving *before* OR-ing is the correctness argument: an org row
`serenity_unbounded_tag_authoring=true` with a brand override
`serenity_tag_search=false` must leave that brand **on** — a naive row-by-row OR
would write the brand a `false` override and revoke authoring it has today. The
script prints the derivation of every scope (`=true(org)` / `=false(brand)`) so
that inheritance is auditable. A scope whose two old flags both resolve `false`
is written as an explicit `false`, because dropping a brand's `false` override
would let it inherit an enabled org row and switch the brand **on**.

**Which scopes are evaluated.** Every scope carrying an old-flag row, plus every
brand that carries *only* a pre-existing `serenity_tag_multi_dimension` override
while its organization still has old rows — that brand inherits the
organization's old state, so its merged value is checked against the derived one
(reported `already-migrated` or `CONFLICT`, never `insert`, and it has nothing to
delete). A scope with no old state anywhere — no rows of its own and no
organization row to inherit — needs no migration and is deliberately absent from
the plan.

**Conflicts stop everything.** A scope that already carries a
`serenity_tag_multi_dimension` row with a different value is **never
overwritten**, and its presence aborts the whole run: `--apply` (with or without
`--delete-stale`) reports every conflict, writes nothing, deletes nothing and
exits 1. There is deliberately **no option to migrate "the rest"** — the scopes
are not independent, so migrating and then deleting an organization's old rows
would change what a still-unresolved brand scope derives on the next run, and the
conflict would resolve itself against a value nobody reviewed. Resolve each
conflicting row by hand (delete it, or correct its value to the derived one) and
re-run; `--org-id` narrows a rehearsal to one organization without ever partially
migrating one. Everything is idempotent, so **recovery from any interruption is
re-running the same command**.

PostgREST gives one transaction per request and no multi-statement one (the only
transactional seam in this repo is a `wrpc_*` function in mysticat-data-service —
see `src/support/slack/llmo-org-move.js`), so the script instead fails safe by
ordering: every new row is re-read and value-checked **before any old row is
deleted**, and a failed verification aborts the run with the old rows intact.
Deletion is a separate opt-in for the same reason it runs *after* the deploy: old
rows still present are what makes a rollback of the deploy a no-op.

| step | command | effect if the deploy is rolled back |
| --- | --- | --- |
| 1 | preview (default) | nothing written |
| 2 | `--apply` | new rows are ignored by the deployed code; old rows still govern |
| 3 | deploy | merged flag governs |
| 4 | `--apply --delete-stale` | old rows are already inert |

```bash
# 0) Credentials from the target env's Lambda config — never hard-code them.
#    Reads work as postgrest_anon; --apply needs the postgrest_writer key.
export POSTGREST_URL=$(aws lambda get-function-configuration \
  --function-name spacecat-api-service-<env> \
  --query 'Environment.Variables.POSTGREST_URL' --output text)
export POSTGREST_API_KEY=$(aws lambda get-function-configuration \
  --function-name spacecat-api-service-<env> \
  --query 'Environment.Variables.POSTGREST_API_KEY' --output text)

# 1) PREVIEW (writes nothing). Keep this output: the counts block plus the
#    per-scope derivation lines are the pre-deploy evidence.
node scripts/serenity-tag-flag-migration.mjs | tee /tmp/tag-flag-migration-preview.txt

# 1b) Optional rehearsal on a single organization first
node scripts/serenity-tag-flag-migration.mjs --org-id <org-uuid>

# 2) APPLY — writes and verifies the merged rows, KEEPS the old ones.
#    Safe before the deploy: the running code does not read the new flag name.
node scripts/serenity-tag-flag-migration.mjs --apply | tee /tmp/tag-flag-migration-apply.txt

# 3) VERIFY independently of the script, before deploying.
#    Every scope from the preview must appear here with the derived value.
curl -s "${POSTGREST_URL}/feature_flags?product=eq.LLMO\
&flag_name=eq.serenity_tag_multi_dimension\
&select=organization_id,brand_id,flag_value,updated_by" \
  -H "apikey: ${POSTGREST_API_KEY}" -H "Authorization: Bearer ${POSTGREST_API_KEY}"

#    Old rows are still present at this point (expected) — count them:
curl -s -I "${POSTGREST_URL}/feature_flags?product=eq.LLMO\
&flag_name=in.(serenity_unbounded_tag_authoring,serenity_tag_search)&select=id" \
  -H "apikey: ${POSTGREST_API_KEY}" -H "Authorization: Bearer ${POSTGREST_API_KEY}" \
  -H "Prefer: count=exact" -H "Range: 0-0" | grep -i content-range

# 4) Deploy the merged-flag code.

# 5) AFTER the deploy — delete the now-inert old rows. Re-verifies every scope
#    first and only deletes the rows of scopes that verified.
node scripts/serenity-tag-flag-migration.mjs --apply --delete-stale

# 6) Post-deploy verification: zero old rows left, and a re-run is a clean no-op
#    (0 scopes to migrate).
curl -s -I "${POSTGREST_URL}/feature_flags?product=eq.LLMO\
&flag_name=in.(serenity_unbounded_tag_authoring,serenity_tag_search)&select=id" \
  -H "apikey: ${POSTGREST_API_KEY}" -H "Authorization: Bearer ${POSTGREST_API_KEY}" \
  -H "Prefer: count=exact" -H "Range: 0-0" | grep -i content-range
node scripts/serenity-tag-flag-migration.mjs
```

Exit status is `0` only when no scope conflicts; `1` covers conflicts, a failed
verification, a bad invocation, or a read/write error. A conflict means nothing
was written or deleted **anywhere**; a failed verification means no stale row of
an unverified scope was deleted. The admin endpoint
above cannot replace this: its `DELETE` sets the org row to `false` rather than
removing it, and neither `PUT` nor `DELETE` can address a brand-scoped override.

One production scope to sanity-check the preview against (an example, not a
special case — the script is generic over every row and scope): org
`a6286f15-86c3-4f18-b4ee-f5f37c894248` (PAT03) carries both old flags `true` at
org scope today, so it must come out as a single
`serenity_tag_multi_dimension=true` org row.


## Endpoint surface

All `/serenity/*` endpoints require `Authorization: Bearer <ims_user_token>`. The route capability depends on the route family (source of truth: `src/routes/required-capabilities.js`, with the FACS counterparts in `src/routes/facs-capabilities.js`): the brand-scoped management routes (prompts, markets, projects, tags, models, jobs) require `brand:read` (GET) or `brand:write` (mutating), and the org-level model/language/prompt-usage catalogues require `organization:read`; the read-only Elements routes (`brand-presence/*`, `source-analysis/*`, `product-analysis/*`, `sentiment-analysis/*` and `seo/:operation`) are `:brandId`-scoped and require `brand:read` (FACS `llmo/can_view`), with the organization access enforced in the controller. (The S2S brand-markets read documented at the end of this section is the exception: it is reachable without an IMS user token, though it still requires `brand:read`.) The `:brandId` path param is UUID-only on this surface — name-based brand lookup is rejected with 400. The slice key for everything is `(brandId, geoTargetId, languageCode)`; the upstream workspace id and per-project upstream identifier are resolved server-side and never leak into request/response shapes.

All upstream project publishes use `POST /v2/workspaces/{id}/projects/{project_id}/aio/publish`.
202 acknowledges a start, not publication. Confirming paths read `/aio/publish/status` before POST.
They accept `done` or terminal failure only for a newer upstream `started_at`; when upstream timestamp
resolution makes the value equal, a changed `finished_at` or an observed `running` → `done`
transition proves freshness instead. A 404 baseline means no previous attempt. The import worker
retries unreadable baselines within its deadline and returns a retryable 503 without posting if no
valid identity can be read. After a conflict settles, the retried start is compared against that
settled attempt rather than the original baseline. Immediate post-202 status 404 remains pending
while the record appears. This compares timestamps emitted by one upstream, never upstream time
against the Lambda clock.

Synchronous `POST /serenity/prompts` cannot confirm completion inside its edge budget, so it always
returns `published: false`. After a prompt write and accepted or conflicting start it also returns
`publishPending: true`; call `/serenity/prompts/finalize` to confirm or recover the staged writes
before claiming publication. `deferPublish: true` remains a draft write without a publish start or
pending-start signal. Durable prompt-import jobs may report `published: true` only after observing
their own attempt reach `done`.

The standalone contract declares only POST 202 and GET 200 as successes; every other HTTP
status fails with a typed, publicly redacted upstream error. GET 200 requires an RFC 3339
`started_at`, `running|done|failed|timed_out` status and, when present, RFC 3339 `finished_at`.
POST 429 is a permanent project/prompt limit rejection, never a transient retry. The path IDs
are trusted upstream identifiers resolved server-side and encoded as individual URL segments.
After a publish-start 409, request paths leave missing or unreadable conflict status pending because
the status API cannot distinguish a paused project from a not-yet-visible attempt. A second 409
also remains pending because another publisher may have won the retry race.

A 409 can mean an in-flight publish or a paused project. Neither it nor a 202 proves completion.
Synchronous prompt create/edit/delete, model-sync, and market-create responses expose
`publishPending` after either an accepted or conflicting start because those clients reconcile live
state explicitly. Direct custom-tag and category/subcategory writes wait for their own async
publish to reach `done` before returning 200/201/204. A create resolving an existing ID compares
the draft and published tag trees: if already live it remains a no-op; if present only in draft,
it starts and confirms a fresh publish without recreating the tag. A delete whose ID is absent
in draft publishes only when it is still present live (a staged deletion); absent in both trees
remains 404 `tagNotFound`. An unreadable pre-POST status cannot suppress a necessary publish start;
without attempt identity, completion remains 409 `publishPending`. `failed` and `timed_out` return 502
`serenityUpstreamError`; entirely unreadable post-start status is 502 with a known baseline,
but 409 pending if the baseline was also unreadable. A conflict, running attempt (including
a later read error), or indistinguishable stale completion returns 409 `publishPending`.
Draft changes are not rolled back.
`POST /serenity/tags` accepts an opt-in `acceptPublishPending=true` query parameter: a pending
publish then returns the usual 201/200 with `publishPending: true` instead of 409 (502 and other
errors are unchanged). Such callers must confirm publication themselves, e.g. via prompt finalize,
since no follow-up job exists for tag-only creates.
Alias, competitor, brand-URL, and site-URL edit paths retain their existing start-only contract:
an accepted start completes the edit response, while a conflict is surfaced as pending.
Multi-market edits finish staging every market before reporting one aggregate conflict. Brand edits
with an already committed DB row surface that state through the Serenity UI or return
`semrushSyncPending: true` for the non-UI path. Site URL updates and primary-site switches persist
the SpaceCat URL/link after Semrush has staged the same value. Flat and subworkspace market creation
retain their project mapping while pending. Resume a paused project as needed, then use the
prompt-finalize endpoint for affected slices to submit and confirm a fresh publish. The publish
endpoint's 429 project/prompt limit response maps to the stable public `quotaExceeded` contract.

Tag create/update responses are not treated as persistence proof: Semrush may echo the requested
node before the draft-tree read model exposes it. The proxy force-refreshes that tree up to five
times over two seconds before failing, while still requiring the exact requested tag id, canonical
name, and parent.

| Method | Path | Purpose | OperationId |
|---|---|---|---|
| GET | `/serenity/prompts?geoTargetId=&languageCode=&page=&limit=&search=&tagIds=` | List prompts for one slice. geoTargetId and languageCode required. `tagFilterMode=faceted-v1` enables authoritative native id-based faceting; plain rows mark otherwise-compatible tags `unverified` because they do not load the complete taxonomy. | `listSerenityPrompts` |
| POST | `/serenity/prompts` | JSON bulk create accepts up to 50 caller-owned upstream `tagIds`, optional per prompt: for a text that already exists, an absent `tagIds` keeps its stored category, subcategory and custom tags while `[]` clears them (CSV: an absent column keeps, a blank cell clears); over-limit returns 409 and name-based `tags` is rejected. Multipart `file` CSV (`geoTargetId`, `languageCode`) always durably accepts a `promptImport` job and returns 202, independent of `serenity_async_classification`. For JSON, that org-level flag controls idempotency-backed durable acceptance; `async: true` with no key, or with the flag off, retains its legacy `classifyPrompts` job contract. | `createSerenityPrompts` |
| PATCH | `/serenity/prompts/:semrushPromptId` | Update a prompt; body carries slice + text + `tagIds` (the full next set; `[]` writes no caller tags, and the server re-adds only `type`/`intent`, so echo `origin`/`source` ids to keep them). A `tags` (name-based) key is rejected with 400. | `updateSerenityPrompt` |
| POST | `/serenity/prompts/bulk-delete` | Delete prompts; body is `{ prompts: [{semrushPromptId, geoTargetId, languageCode}], reason?, note? }`. The optional removal `reason` (`inaccurate`, `off_focus`, `redundant`, `expired`, `other`) and free-text `note` (truncated at 500 chars) are recorded best-effort as one private product-feedback record (S3, ABV learning-data bucket, under `product_feedback/prompt_library/`), only for prompts this request actually removed. | `bulkDeleteSerenityPrompts` |
| POST | `/serenity/prompts/finalize` | Start or confirm async AIO publish for up to 50 authorized slices. With `Idempotency-Key`, reserve each project durably, start it once, and confirm that attempt on replays for 24 hours; older `done` evidence never confirms newer writes. Unkeyed calls retain legacy start-on-each-call behavior. | `finalizeSerenityPrompts` |
| POST | `/serenity/prompts/bulk-tags` | Validate mutation ids and enqueue an assign/remove set operation without scanning prompts synchronously. The request supplies exactly one cohort selector: a faceted `filter`, or 1–200 explicit `promptIds`. Filter mode freezes the normalized filter; id mode stores the ids and reports missing prompts as `promptNotFound`. The worker force-refreshes taxonomy and resolves the worker-time cohort under the 20,000-prompt ceiling; per-item over-limit sets fail loudly. Optional `Idempotency-Key` includes the cohort selector in the canonical request and replays it for 24 hours. Publish runs only after an update or an explicitly marked prior failed-publish recovery. | `bulkTagSerenityPrompts` |
| GET | `/serenity/prompts/jobs/:jobId` | Poll `classifyPrompts`, `promptImport`, and bulk jobs. `COMPLETED` is terminal processing, not necessarily business success: inspect `result.outcome` and `publishResults`. Prompt-import row arrays are paged with `resultCursor`/`resultLimit` (up to 100 per array); `resultPage.counts` and `nextCursor` expose totals and continuation. Bulk-tag failures use separate `failureCursor`/`failureLimit`. | `getSerenityPromptsJobStatus` |
| GET | `/serenity/markets` | List markets configured for the brand (incl. live `status`) | `listSerenityMarkets` |
| POST | `/serenity/markets` | Onboard a new (brand, geoTargetId, languageCode) slice (accepts `siteId` in place of `brandDomain`) | `createSerenityMarket` |
| PUT | `/serenity/markets/default` | Set an existing slice as the brand default, or clear it with two nulls (both modes; LLMO prompt-write authority required) | `setSerenityDefaultMarket` |
| DELETE | `/serenity/markets/:geoTargetId/:languageCode` | Remove a slice (idempotent; upstream-first, DB-second) | `deleteSerenityMarket` |
| GET | `/serenity/tags?geoTargetId=&languageCode=` | Unique tag names for one slice. Add `parentId` (present, even empty) to switch to the nested-tree read instead: `parentId=''` returns root categories with `childrenCount`, `parentId=<tagId>` returns that root's children with a `path` breadcrumb. | `listSerenityTags` |
| POST | `/serenity/tags` | Create/resolve a tag on one slice; body is `{ type, name, geoTargetId, languageCode, parentId? }`. `name` is always BARE — a `:` is rejected, as is a reserved dimension-root name. `category` and `tag` are customer-owned open dimensions. `source` is server-owned open. `intent`, `origin`, and `type` are server-owned closed dimensions with fixed enums. Server-owned values reject `parentId` and use idempotent resolve-before-create. | `createSerenityTag` |
| PATCH | `/serenity/tags/:tagId` | Rename and/or re-parent a tag by its upstream id. `name` is a bare value. `parentId`: an id RE-PARENTS within the tag's own dimension, omitted preserves the current parent, and an explicit `null` is rejected — the root level is reserved for the six dimension roots. The new parent may be neither the tag itself nor one of its descendants (400): upstream stores a parent pointer rather than a tree and would accept the edge, leaving the tag's subtree reachable from no root, and so unreachable and unrepairable through this API. The proxy always re-sends a parent upstream, because a PATCH that omits one promotes the tag to a root. A dimension root (400), a closed dimension's value (400), and an unknown id (404 `tagNotFound`) are all refused. | `updateSerenityTag` |
| GET | `/serenity/tags/:tagId/impact?geoTargetId=&languageCode=` | Return the complete subtree, distinct affected-prompt count, and quoted revision used by guarded delete. Roots, server-owned tags, and read-only taxonomy branches are refused. | `getSerenityTagImpact` |
| GET | `/serenity/tags/search?geoTargetId=&languageCode=&q=&limit=&cursor=` | Search the plain `tag` dimension (never `category`/other dimensions) for names/paths containing `q` (NFKC-normalized, case-insensitive), ranked exact > prefix > substring > path. **Rollout:** default-off per brand behind `LLMO/serenity_tag_multi_dimension` — the SAME flag that unlocks arbitrary-depth custom `tag` authoring (create/rename/re-parent beyond depth 2/3), since cross-level search and deep authoring ship as one capability; the environment-wide `SERENITY_TAG_SEARCH_DISABLED=true` switch is an independent emergency backout for this endpoint alone and never disables deep authoring. **Cost profile:** every call — including each subsequent cursor page — re-walks the complete tag tree from Semrush with no caching (up to `SERENITY_TAG_TREE_MAX_PARENTS` parent reads and `SERENITY_TAG_TREE_MAX_PAGES_PER_PARENT` pages per parent at concurrency `SERENITY_TAG_TREE_CONCURRENCY`, bounded by `SERENITY_TAG_TREE_MAX_DURATION_MS`), so a type-ahead client MUST debounce. A `200` is never budget-truncated — budget exhaustion and traversal failures fail closed with `503` (`tagTreeLimitExceeded` for configured ceilings, `tagTreeReadIncomplete` when an upstream level cannot be proven complete, and `tagTreeDataIntegrity` for contradictory tree relationships) instead of returning partial matches — but it is a level-by-level read, not a point-in-time transaction: a tag created into an already-visited level mid-walk is simply absent until the next call, and `complete: true` asserts only "not truncated". Returns an opaque, versioned base64url JSON `cursor` for the next page (`null` once exhausted), bound to the normalized query and taxonomy revision. The cursor carries no organization, brand, workspace, project, or authorization authority: every page reauthenticates, resolves the project server-side, and re-reads the taxonomy; a revision change returns `409 tagSearchSnapshotChanged`. The emergency environment switch returns `503 tagSearchUnavailable` after normal org/brand authorization and before Semrush project resolution or traversal. | `searchSerenityTags` |
| GET | `/serenity/models?geoTargetId=&languageCode=` | AI models for one slice (catalog mode when no params) | `listSerenityModels` |
| PUT | `/serenity/models` | Replace the AI-model set for one slice (publishes after change) | `updateSerenityModels` |
| POST | `/serenity/activate` | Ordinary pending approval ensures only a sub-workspace. Slack-created pending brands may opt into `completeOnboarding` to provision explicit markets before activation; active brands support body-driven reactivation | `activateSerenityBrand` |
| POST | `/serenity/deactivate` | V1 deactivate: decommission the sub-workspace and leave the brand unprovisioned | `deactivateSerenityBrand` |

**Keyed finalize recovery:** deploy the durable keyed-finalize API before a UI relies
on `Idempotency-Key` to turn retries into status-only confirmation. Keep one key for
the publication operation, including inline-to-background recovery, and mint a new
key for a new write. The claim is scoped to the authorized organization, caller,
brand and workspace, and binds normalized slice pairs; changing slices returns
409 `idempotencyConflict`. Invalid slices or an unresolved caller identity are
rejected before reservation. Equivalent pair representations and ordering replay
the same operation. An expired unique slot awaiting cleanup returns 503
`finalizeOperationUnavailable`; retry the same key later rather than rotating it.
Each project's pre-start status is saved before POST, and an observed fresh
attempt identity is retained for subsequent reads. `running` remains pending;
`done` confirms publication; `failed`/`timed_out` and definitive publish 4xx
rejections are terminal for that key. Quota failure retains the legacy
`publishQuotaExhausted` code and error log. A project-specific baseline, storage,
or cleanup error is contained in that project's outcome; sibling work is awaited
and its per-slice response is retained.
No caller credentials or prompt text are persisted. The normal idempotency-key
expiry cleanup reaps these records after 24 hours; automatic UI recovery must stay
within that window (the edit tracker stops after 15 minutes).

A conflicting start was definitively rejected and may be retried once the other
publish settles. A lost start response, process death after reservation, or failed
acceptance checkpoint cannot prove whether a publish started: keep it pending
instead of starting another one. Such cases require explicit support recovery;
never automatically rotate the operation key to work around uncertainty. When the
upstream latest-attempt-only status cannot prove freshness, or changes after the
attempt identity was observed, confirmation also stays pending rather than
claiming success for an unrelated publish.

Attempt pins and terminal confirmations are separately, uniquely reserved evidence
records. Concurrent replays cannot overwrite a completed result or replace the
first observed attempt with stale status. The strict attempt pin deliberately
keeps an operation pending if the vendor's latest-only status moves to an
unrelated attempt before this one can be confirmed; support must resolve that
uncertainty instead of inferring success. This costs at most four small records
for a single-project request (request, acceptance, observed attempt, terminal).

**Durable prompt-import rollout:** `LLMO/serenity_async_classification` is an
organization-level flag for idempotency-backed manual JSON requests; it does
not gate whole-file CSV imports. CSV imports for all intended organizations
use the durable `promptImport` job path. For JSON, disabling the flag stops
*new* idempotency-backed durable acceptance but leaves legacy synchronous and
`async: true` behavior unchanged; already accepted jobs run to a terminal state.
Every organization accepting CSV imports needs `SERENITY_MARKET_JOBS_QUEUE_URL`
configured to the lease-aware worker queue with SQS visibility strictly above
the 930-second job lease and 900-second Lambda timeout. Missing configuration
rejects acceptance with 503 rather than silently using the shared queue. To
reject new CSV uploads, unset `SERENITY_MARKET_JOBS_QUEUE_URL` in api-service
configuration; `acceptPromptImport` then rejects acceptance with HTTP `503`. This
is a broad producer stop, not CSV-specific: it also prevents new durable JSON
imports and market-generation jobs from being enqueued. It does not cancel jobs
already accepted.
Transient pre-write import work is retried once inside the worker while the
accepted deadline permits; redelivery after the required >930-second SQS
visibility is too late for the 15-minute customer window.
The prompt-import lease claim also retries once with the same token, so a
committed claim whose response was lost remains owned by that delivery; no
work proceeds without confirmed lease ownership. Every durable prompt-import
terminal row written from this rollout onward—including enqueue rollback after
job deletion fails, an early handler failure, an expired deadline, or a
token-exchange failure—sets `ended_at` and removes both
`metadata.promiseToken` and `metadata.promisePair` before persistence. Only
after a terminal save succeeds does the enqueue or worker path invalidate
its copied IMS token; an already-rejected token does not require invalidation.
If enqueue fails but the newly created job is successfully deleted, no
terminal row is saved and no token is invalidated: the caller can retry with
the same token, which may also be owned by a parent job.
If both deletion and fallback persistence fail after an enqueue rejection, no
SQS message exists to redrive. The paired rollback warnings are a manual
recovery signal keyed by job id; this service defines no automated alert, so
rollout monitoring must query both fixed warning messages. Inspect that
`AsyncJob` through environment-admin tooling; when the row still exists, use
the IMS consumer on its stored `promisePair` to invalidate the stored token,
then delete the orphan after recording the incident. Handle the token only in
the secure operator process: never paste it into tickets, Slack, or incident
notes, and record only the job id. When the row is absent, the caller still
owns the token and may retry. Do not run the DLQ `recover` command for this
case; there is no queued message, and no unattended sweeper handles these
orphans.

A completed handler's terminal save retries once within the accepted/Lambda
budget without rerunning Semrush writes. If terminal persistence reports failure,
the helper restores the credential and previous `ended_at` in memory and retains
the CSV; it does not revoke the token. The database row normally remains unchanged
for redelivery or operator recovery, but an ambiguous save may have committed the
credential-free terminal row. The copied token then remains valid only for its
bounded IMS lifetime; this window is accepted to avoid revocation without durable-
save proof. Failure logs contain only the job id, aggregate result counts, and
bounded error name/code fields, never the delegated credential or database body.
The read-time fallback that reports a stranded `IN_PROGRESS` row as FAILED is not
a durable terminal row and does not itself set `ended_at`.
Replace-mode prompt updates also retry once after a transient 429/5xx/network
response. An ambiguous create response is published and checked against the
live prompt index before retrying only rows proven absent; the retry is
published and checked again.
Unconfirmed publication never authorizes a second create. A second transient
failure ends affected rows as failed; a terminal job failure sets
`retryable: true` and cleans up stored CSV input. Resubmit with a **new**
idempotency key; the same key replays the terminal failed job. After enqueue,
a confirmed claim is required before returning 202. If claim persistence
cannot be confirmed, acceptance returns 503 without deleting the queued job
or CSV; repeat the same key to recover the original job when persistence or
worker delivery is proven.
An otherwise stranded `IN_PROGRESS` job is reported as `FAILED` with
`retryable: true` after the accepted deadline plus a 60-second grace, without
mutating its stored state. A late SQS delivery first wins the atomic lease, then
persists that same terminal failure before token exchange; a duplicate cannot
fail a still-running job, and the status cannot flip to `COMPLETED`.

Before enabling the 3,000-row ceiling in production, run the linked spec's
maximum-size acceptance-to-live load gate in dev and stage.

The above are prefixed with `/v2/orgs/:spaceCatId/brands/:brandId`.

Legacy Elements analytics tag filtering uses root-first `tagPath` values rather
than native tag ids. The following routes still accept `tagPath` and require
`tagFilterMode=elements-faceted-v1` when it is supplied. All paths below are under
`/v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/`:

- `prompts`
- `topics/:topicId/prompts`
- `stats`
- `competitor-summary`
- `prompt-rankings`
- `url-inspector/cited-domains`
- `url-inspector/url-prompts`
- `url-inspector/owned-urls`
- `url-inspector/domain-urls`
- `url-inspector/stats`
- `url-inspector/prompts/count`

The distinct mode token prevents clients from treating the incompatible native
and Elements filter engines as the same contract. Source Analysis and Sentiment
Analysis have their own tag filtering contracts.

The five metric routes `market-tracking-trends`, `kpi-headlines`,
`source-visibility-headline`, `sentiment-overview` and `topics` reject either
`tagPath` or `tagFilterMode` with HTTP 400 (`Unsupported query parameter: <name>`),
even if empty. Use their dedicated `category`, `type`, `origin` and `source`
filters instead; multiple categories are matched with OR semantics.

Three **org-level** catalogue routes are brand-independent (prefixed with `/v2/orgs/:spaceCatId`, no `:brandId`) and are used to populate UI selectors before any brand/market exists:

| Method | Path | Purpose | OperationId |
|---|---|---|---|
| GET | `/serenity/models` | Global AI-model catalog (`GET /v1/ai_models`) | `listSerenityOrgModels` |
| GET | `/serenity/languages` | Supported Semrush language catalog (`GET /v1/languages`) | `listSerenityOrgLanguages` |
| GET | `/serenity/locations?q=` | Semrush location search for the market picker (`GET /v1/locations`); 404 while `FT_LLMO-7548` is off (see "Sub-national project create" below) | `searchSerenityOrgLocations` |

### Sentiment Analysis dashboard (LLMO-7837)

Six curated, read-only routes back the Semrush Enterprise Sentiment Analysis dashboard — an Elements POC, following the same pattern as Source Analysis (LLMO-7736). All are prefixed `/v2/orgs/:spaceCatId/brands/:brandId`. `tagPath`/`tagPaths` use the same tag grammar as Source Analysis: no `tagFilterMode` is required or read, and all selected tags are ORed in one flat `CBF_tags` group. See `docs/specs/sentiment-analysis-dashboard.md` for the full request/response contract.

| Method | Path | Purpose | OperationId |
|---|---|---|---|
| GET | `/serenity/sentiment-analysis/filters` | Sentiment Analysis filter dimensions for a brand: markets (from `BrandSemrushProject`, never a Semrush element call), models/tags/availableDates, and bounded, searchable Brand/Product pages, scoped to one resolved Semrush project. Omitted `projectId` on a multi-market brand answers 200 with `needsProjectSelection: true`, never 400. | `getSerenitySentimentAnalysisFilters` |
| GET | `/serenity/sentiment-analysis/dashboard` | Compact Sentiment Analysis dashboard: all ten data elements (Sentiment Change, Sentiments Over Product, Neutral/Negative/Positive Sentiment, Sentiment by Tag, Brand Sentiment Leaderboard, Sentiment Over Time, Mentions by sentiment, Concept Sentiment Explained) fetched with bounded concurrency, each table capped at 10 rows (the Sentiment Change block in the Semrush page order with an exact `total`, as on the sentiment-changes route), the leaderboard capped at 25, and Sentiment Over Time aggregated to day/week/month buckets. Independent per-block failures are reported via `errors`/`partial` — a failed block is `null`, never a success-shaped empty dataset. | `getSerenitySentimentAnalysisDashboard` |
| GET | `/serenity/sentiment-analysis/sentiment-changes` | Paginated Sentiment Change rows for a brand. Without `sortBy`, the whole table (at most 1,000 rows, 1 MiB) is fetched unpaginated and returned in the Semrush page order (`sentiment` ascending, ties in the Semrush server order) with an exact `total`; outside those bounds, or when the 6-second full fetch times out, it falls back to server paging. An explicit `sortBy`/`sortDirection` selects from a server-owned allowlist plus a deterministic tie-breaker and reports `hasMore`/`nextOffset`, never a fabricated `total` (LLMO-8522). | `listSerenitySentimentAnalysisChanges` |
| GET | `/serenity/sentiment-analysis/product-sentiment` | Paginated Sentiments Over Product rows for a brand. `sortBy`/`sortDirection` select from a server-owned allowlist plus a deterministic tie-breaker; reports `hasMore`/`nextOffset`, never a fabricated `total`. | `listSerenitySentimentAnalysisProductSentiment` |
| GET | `/serenity/sentiment-analysis/tag-sentiment` | Paginated Sentiment by Tag rows for a brand, same pagination/sort contract as Sentiments Over Product. | `listSerenitySentimentAnalysisTagSentiment` |
| GET | `/serenity/sentiment-analysis/concepts` | Paginated Concept Sentiment Explained rows for a brand (a very large table for the current scope); `hasMore` is derived from the raw upstream page length rather than an exact total. | `listSerenitySentimentAnalysisConcepts` |

### Product Analysis (S08)

The active GETs under `/v2/orgs/:spaceCatId/brands/:brandId/serenity/product-analysis`
are `filters` (`getSerenityProductAnalysisFilters`), `dashboard`
(`getSerenityProductAnalysisDashboard`), `product-details`
(`getSerenityProductAnalysisProductDetails`), and `prompt-details`
(`getSerenityProductAnalysisPromptDetails`). Internal elements, view
switching, pagination, and full-response reads stay behind validated parent
selectors; no arbitrary element endpoint is exposed. S01 adds internal M1/M5/M6 definitions in
`src/support/elements/definitions/product-analysis.js`: metadata-decoded concept
vectors, exact-count table pagination, and server-owned performance sorts.
Performance `mentions` uses responses with mentions; `rawMentions` retains the
separate upstream count. Null cells remain null. Malformed/unmapped pivot metadata
fails explicitly rather than dropping columns. S02 adds M2/M3/M4 and F1-F5
definitions in the same type-checked module. Scatter changes retain within-period
semantics; trend points use ordered metric vectors and upstream date/week/month
buckets, with Elements notes retained and separate annotations marked unverified.
The default ten scatter points and seven trend products are local display choices,
not global product filters. They follow the Semrush page defaults: scatter points
are the highest end-date share of voice; trend products are the highest value of
the selected metric on the latest date, and the default trend metric is share of voice. The leaderboard pages only its fixed top-ten cohort;
brand selection uses its simple scalar mapping and global product selection is
not forwarded. Catalog requests follow their own frozen dependencies. Ignored
upstream paging is handled with bounded local output; hierarchy statistics,
available rows, unknown totals and capped-source completeness remain distinct.

S06 uses organization access checks, active-brand gating, and
`authorizeBrandSubWorkspace`. A missing sub-workspace or one equal to the parent
is refused. Projects must belong to this brand and not be deleted.
Multiple markets return safe choices (200 for filters, 400 for dashboard/details).
All four routes map to S2S `brand:read` and FACS `llmo/can_view`. Existing IMS/
promise-token and S2S API-key transport behavior is unchanged.

`section=all` fetches M1-M6 with fixed five-row previews, seven trend products
and ten scatter points. Selected `concepts`, `changes`, `trend`, `leaderboard`
or `performance` reads fetch only their data legs, plus required resolution
catalogs. Performance requires `view=date-range` or `view=start-end`.
Explicit paging/sorting is allowed only for a selected table, never a composite.
Dynamic concept sorts first obtain the context dictionary, then fetch the
sorted M1 page. A selected dictionary preserves upstream index order.
Filters support `dimension=all` or any F1-F8 catalog, including
`detail-products`, `legacy-tags`, and `response-brands`.

Product-details requires one nonblank product for every section, resolved through
F6's detail-product/brand-fallback catalog, never dashboard F2. `all` fetches D1-D6
with a fixed five-row rankings preview; `metrics` fetches D1-D4, `rankings` only
D5, and `trend` only D6. Selected rankings alone accepts paging and the nine
server-owned sorts (default: days with mention descending, then topic volume
descending, with prompt/model ties, as on the Semrush product page). The trend's
default metric is share of voice, as on the page.
Trend alone accepts bucket/metric controls and F7 `legacyTag`; F4 hierarchical
`tags` remains a separate equality selection. F6 depends on primary dates/models/
Prompt conditions, not brand; F7 depends only on models/Prompt conditions.
Failed, incomplete, capped or ambiguous sources cannot resolve a selection.
Inherited brand selection is explicitly not applied to D1-D6.

Prompt-details requires one nonblank exact `prompt` in every section. It uses
simple `keyword`, never a broad advanced Prompt condition. Default `all` fetches
P1/P3/P4/P5/P7 with five-row previews and weekly visibility. `sources` requires
`view=date-range` (P1) or `view=latest` (P2); `query-fanout` fetches P3 only;
`responses` fetches P4 only; `visibility` selects `autoBucketing=week` (default,
P5) or `month` (P6); `rankings` fetches P7 only. `response` deliberately requests
P8 with one explicit model and valid `responseDate`. No alternative view or
full text is eagerly fetched to advertise actions.

Only explicit `responseBrand` selections resolve through the Responses-specific
F8 catalog. Omission applies no response-brand filter or F8 read, as approved
in S08. Main-brand/product catalogs are not substitutes. Failed, incomplete,
capped or ambiguous F8 sources fail closed. The brand filter applies only to
P4. Its continuation keeps that filter; destinations without a response-brand
mapping do not inherit it. The product stays verbatim as navigation context,
without a product-catalog lookup, as approved in S08. This avoids rejecting a
valid product-detail brand fallback against a different dashboard catalog.
Product/brand navigation context never becomes
unsupported P1-P8 filtering. P3 applies dates and exact keyword only.
Tags-only nested conditions work only on supported selected sections. Advanced
Prompt conditions fail explicitly; any advanced AST on `all` or `query-fanout`
fails before catalog/data calls because P3 cannot represent it.

Selected tables retain their owning sorts, exact/unknown totals, source
completeness and returned-row offsets. Responses keep 512-byte previews and
known/unknown boolean states. Rankings report upstream closest dates separately
from requested dates. Visibility preserves upstream buckets, duplicate points,
gaps and Elements notes. Explicit full text remains complete or returns a
failure/budget choice; recorded truncated excerpts never become complete text.

Cards preserve upstream aggregates (D2 uses `prompts_mentioned`), not derived
rankings/trend values. Empty cards remain successful nulls. By explicit S07
approval, malformed/missing aggregate values are now rejected as failed blocks,
including empty strings, booleans and non-finite numbers; explicit null, zero,
finite numeric strings and position sentinels are retained. D1/D2/D4 use singular
`CBF_date`, D3/D5/D6 plural `CBF_dates`. D5 alone uses join formatting and a simple
product; other legs use union and advanced product equality. Rankings preserve
days-with-mention versus responses, 0-100 visibility and decoded model context.
D6 preserves fractional metrics, upstream buckets, duplicate dates and gaps
without synthesis, using `y__responses_with_mentions` and the exact product label.

Only canonical query names are accepted. Arrays use repeated keys; scalar
duplicates, aliases, segment inputs and incompatible selectors are 400s.
Bounds are strict, not clamped: limit 1-100 (default five), offset 0-10000,
four advanced group levels, 50 AST nodes, 512 UTF-8 bytes per leaf,
4096 original JSON bytes (including whitespace), and 8192 encoded query bytes.
Prompt supports all ten approved operators; Tags supports only `contains`
and `not_contains`. Prompt-only catalog dependencies reject Tags/mixed
conditions instead of dropping leaves. Catalog selection fails closed on
failed, capped or incomplete sources. F4 is always read as the whole unpaged
tag tree, like the Semrush page, and paged locally. Its statistic counts raw rows
before the tree is built (93 tags against 112 rows for Lovesac), so it is kept in
`reportedTotal` for information only and does not make the tree incomplete.

Defaults are `search-gpt`, the last 30 UTC days including today, and the preceding
equal-length comparison. `modelScope=all` is distinct from omission and conflicts
with `models`. Complete valid custom date pairs may use unequal comparison
lengths. Day presets include today and N-1 preceding days. Rolling calendar
month/year presets include the same day N months/years earlier, clamped at month
ends/leap days, through today. The supplied October 5 UI screenshots confirm
August 5 through October 5 for Last 2 months. Previous month is the full preceding
UTC calendar month. All-time resolves F5's actual available project/context
dates without a historical cap.

The complete serialized response, including scope, actions, notes and errors,
must fit 28672 UTF-8 bytes by default. Explicit larger pages/display selections
or custom dates/presets may use more, but always strictly fewer than 50000 bytes.
Over-budget output returns `outputBudgetExceeded` with an explicit smaller-read
choice, never silently drops content. Dashboard fractional metrics are rounded
to 8 significant digits; integers stay exact. If the default dashboard
(`section=all`) still exceeds its budget, the historical trend carries only the
selected metric, the response reports `trimmed.historicalTrend=metrics`, and
`actions` offers `section=trend` to load all metrics. Only if that still does not
fit does the dashboard return `outputBudgetExceeded`. Successful empty blocks stay empty;
failed blocks are null with bounded sanitized errors and `partial=true`.
Continuation actions retain full context, validated selectors and actual offsets.
They reference only the four implemented parent operations.
A dashboard with a resolved product offers product-details; product-details
offers the existing dashboard and F6 filter drill-downs when compatible.
Legacy-tag trend never offers cross-operation actions that would discard its scope.
S08 completes the approved S07 deferral: both product-details `all` previews and
selected `rankings` pages publish exact prompt/decoded wire-model actions.
Actions override broad model scope with the row's exact selected model. The
controller merges authorized shared context and revalidates the destination.
As approved in S08, inherited advanced conditions that prompt elements cannot
apply omit these actions and return `actions.omittedReason`. Conditions are
never removed or flattened. A generated action that the destination would reject
as input (for example a blank or oversized upstream prompt, or a continuation
pushed past the 8192-byte query bound) is also omitted and counted in
`actions.omittedReason`; it never fails the parent read.
Exact selections resolve against every row of a proven-complete catalog by exact
value, then case-insensitive label/value alias. Only duplicate matches are
ambiguous, so more than 100 substring hits never block an exact value.
ABV registration remains separate future work.

Elements notes and `annotationAvailability` remain intact. The separate notes
API is omitted under the approved delivery exception. It remains
`separateApi: unverified`; HTTP 401 and its non-empty schema were not resolved.
No separate API call, browser cookies or invented notes URL is used.

Scoped unit and PostgreSQL/HTTP tests cover dispatch, tenant authorization,
catalogs, validation and response budgets. The deployed authentication smoke
suite is `test/e2e/serenity-product-analysis.e2e.js`. It uses the existing
`IMS_ACCESS_TOKEN` opt-in and skips in production or without that token.
Run `npx mocha --timeout 30000 test/e2e/serenity-product-analysis.e2e.js` only
against an approved dev deployment. It sends tokenless reads and expects 401.
Live FACS/CDN and assembled ABV acceptance remain S17 work.

S09 extends the existing PostgreSQL suite rather than adding a parallel suite.
It exercises every approved section/view/bucket with S2S API-key and interactive
IMS/promise-token transport. It runs the real FACS wrapper with simulated
rollout evaluation, including JWT permissions, database brand grants and grant
removal. Only the vendor exchange and exact Elements fetch paths are simulated.
The suite validates active OpenAPI bodies, wire envelopes, selected-leg actions,
catalog failures and complete UTF-8 budgets. See `test/it/README.md` for fixture
ownership and the scoped command. These checks do not prove deployed auth/CDN/FACS.

Shared helpers can return JSON `{ message }` or S2S plain-text denial rather
than the controller's `{ error, message }`. The four active contracts document
those existing responses, including authentication 401 and workspace-conflict
409. Market and catalog ambiguity responses honor the caller's actual output
budget. Prompt navigation product provenance is reported as caller-supplied,
never catalog-resolved.

S03 adds D1-D6 and F6/F7 definitions. Detail data requires one exact resolved
product. KPIs retain upstream aggregates and fractional SOV/visibility; rankings
map mentions to days with mention, days to responses, and preserve already-percent
visibility. Mixed singular/plural date prefixes and D5's simple product mapping
remain element-specific. D6 labels its compact series with the selected product,
preserves upstream buckets/gaps/notes, and keeps legacy-tag contains separate from
hierarchical-tag equality. F6 retains its distinct fallback catalog without F2's
brand dependency; F7 depends only on explicit models and Prompt conditions.
Both catalogs bound ignored upstream paging locally and never mark capped
sources complete. S04 adds P1/P2 Sources, P3 Query Fan-Out and P7 Prompt Rankings.
All require one exact resolved prompt in simple `keyword`, without inherited
product/brand filters. P1 reuses `PROMPT_SOURCES`; P2 retains its end-date equality
and distinct position/count fields, without inventing range fields or absent titles.
P3 forwards only singular dates, not models or tags; its fan-out is not model-specific.
P1/P2/P7 support models, hierarchical tags and advanced Tags conditions only.
Unsupported advanced conditions, including mixed Prompt/Tags groups, are rejected
without weakening AND/OR semantics. Exported per-element mapping declarations
support later explicit filter-coverage reporting. P7 duplicates all four dates
into simple filters and preserves upstream closest dates separately from requested
dates. All four tables use server-owned sorts with identity ties and verified
upstream pagination; exact/unknown totals, returned rows and source completeness
remain distinct. Null, zero and position sentinels are retained.
S05 adds P4 Responses, P5/P6 week/month Prompt Visibility, explicit P8 full text,
and F8 response-brand catalog definitions. P4 reuses `PROMPT_AI_ANSWERS` and
applies only its distinct `responseBrand` selection, never the inherited brand
or product. Its previews are bounded to 512 UTF-8 bytes without splitting code
points, with an explicit truncated flag; known boolean states and unknown
string/null states remain distinct. Upstream pages retain exact/unknown totals
and returned-row continuation offsets. P5 reuses `PROMPT_VISIBILITY`; P6 keeps
its distinct month ID. Both preserve upstream bucket dates, fractional values,
null/zero/sentinels, gaps and Elements notes without local aggregation.
P8 is a separate explicit builder requiring one selected model and `responseDate`;
only its current end-date node becomes equality on that selected date. Requested
date context stays unchanged. Full text is never preview-truncated, and recorded
truncated fixture excerpts cannot be labelled complete. The prompt-details parent enforces
the complete serialized output budget. F8 reuses `SENTIMENT_ANALYSIS_BRAND_FILTER`,
forwards project context only, and bounds ignored upstream pagination locally;
known default selections are preserved and unknown defaults are omitted rather
than coerced to false.

**Approved annotation exception (2026-10-05): retain Elements notes and omit
the separate notes API.** This limitation no longer blocks the approved
delivery scope. The separate transport/non-empty schema remains unverified.
On 2026-10-05 the recorded
v3 notes read path returned HTTP 401 to a server-side API-key probe without
browser cookies. This does not prove all other approved transports unavailable,
and the earlier empty browser envelope does not establish a non-empty schema.
See `test/fixtures/product-analysis/annotations-capture.json`. No guessed v4 URL,
annotation mutation or successful empty fallback was introduced.
Elements notes remain available. Future services must not call the separate notes
API for this delivery or claim complete separate-annotation support. They must
preserve notes/availability through the existing parent response contracts.
All prompt sections are wired through the existing Elements transport.
See the [frozen contract and evidence](specs/2026-10-05-product-analysis-s00.md)
and `openapi/product-analysis-api.yaml` for schemas, approved bounds, verified
public-transport behavior, and remaining annotation/historical gates.

### SEO (organic search) read surface (`GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/seo/:operation`)

One read-only route over Semrush SEO Enterprise, eight allowlisted operations (`src/controllers/seo.js`, `src/support/seo/`; contract in `openapi/serenity-seo-api.yaml`). It does not use the Serenity (AI-visibility) activation state. The caller's organization access is checked first (403 `orgAccessDenied`, before the operation name is looked at), then the brand, then the organization-level workspace model.

**Organization-level `serenity_v2`.** SEO and URL Inspector use `resolveBrandReportScope` with live `brand_to_semrush_projects` rows for the authorized brand. Organization ownership comes from that brand; project rows supply `semrush_workspace_id`, not an organization column. A single UUID `workspaceId` selects a mapped, non-root workspace in the organization's tree that the caller can reach. Omission defaults only when exactly one mapped workspace is reachable; multiple reachable candidates return 409 `workspaceSelectionRequired`. Project and locale filters apply after workspace selection and cannot choose a workspace implicitly. Only the selected workspace's live brand mappings contribute. SEO additionally intersects those project IDs with its selectable upstream catalog; a domain match never grants access. Selecting one SEO project preserves the selector's full authorized project inventory. Portfolio metrics and target-label reads are per mapped project, never workspace-wide. URL Inspector filters, tables, KPIs and both Semrush URL-to-prompts paths use the same boundary. In the legacy bridge, an unmapped brand with no explicit project or workspace selection retains its Mysticat path only after the existing `serenity` rollout flag confirms it is not enrolled. Brand overrides retain their precedence over the organization rollout value. An enrolled brand with missing mappings, unreadable eligibility, rejected v2 selection or failed Semrush read never falls back to Mysticat. Typed report authentication/request errors retain their status, and report failures use the Elements upstream-error semantics with sanitized responses and server-side diagnostics. Scope discovery has the separate fail-closed error contract below.

Repeated, blank or malformed selectors return 400 `invalidWorkspaceSelection`; an unavailable selection, empty live mapping inventory or valid locale filter with no matching mapped projects returns 404 `workspaceNotAvailable`; project mismatches return 400 `projectWorkspaceMismatch`. Report locale filters use the shared Serenity language-code validator; blank or malformed language codes return 400 before project mappings are read. Incomplete live project identity returns 409 `projectIdentityUnavailable`, and scope-storage, workspace-model flag-read or reachability-service failures return 503 `workspaceScopeUnavailable`. Tree and unexpected role-probe failures retain structured, secret-scrubbed server-side diagnostics; client responses remain generic. Errors contain no inaccessible workspace names or counts. Deployment to a v2-enabled environment requires the CT-ROW producer's `semrush_workspace_id` column, live-row backfill and T9 fixture/role-matrix validation. The producer's `uq_brand_to_semrush_slice_live` index limits creation of distinct same-locale projects; it does not prevent these read-only APIs from serving valid existing mappings. API fixtures using that row contract do not establish live deployment readiness. Brand-level flags cannot enable v2.

Role-probe 403/404 responses mark a candidate unreachable. Other role-probe failures, including 401, and workspace-tree failures return 503 `workspaceScopeUnavailable`, not a report-authentication error. Restoring a usable caller identity or workspace binding may be necessary; blind retries with an unsupported principal or unchanged configuration need not succeed.

Server-side `Report workspace not available` informational diagnostics distinguish `empty_live_inventory`, `selection_not_available`, `no_reachable_workspace` and `no_locale_match` through a `reason` field. An explicit selection without a matching live mapping, or outside the organization's tree, uses `selection_not_available`; `empty_live_inventory` applies when no workspace is selected and the inventory is empty. The resolver's unavailable-scope, tree-read and unexpected role-probe diagnostics share scrubbed authorized brand/org and available request context. Role-probe failures also identify the validated workspace server-side. Client responses contain no candidate workspace identities or counts. A shared reporting-boundary policy logs unexpected model-read failures as `Report workspace model read failed`, retaining their original cause and request context. The `source` identifies SEO or the specific URL Inspector caller, including URL prompts and prompts-by-URL. Ordinary typed flag-read failures retain the flag reader's diagnostic without a second cause log at that boundary. Expected SEO scope failures use the structured request-failure diagnostic; an unexpected model failure deliberately has both its cause diagnostic and the structured response outcome.

Organization-v2 mapped URL-to-prompts reads require an IMS user principal to establish caller workspace reachability. An S2S caller receives 503 `workspaceScopeUnavailable`, without an admin-key transport or Mysticat fallback. The selector-free, confirmed non-Semrush legacy bridge retains its existing S2S behavior. SEO brands without live v2 mappings return 404 rather than reading a legacy brand or organization workspace.

**Legacy workspace resolution** (`resolveSeoWorkspace`, organization-level `serenity_v2` off or absent), first match wins: the brand's `semrushSubWorkspaceId` (source `brand`), the `SEO_WORKSPACE_OVERRIDES` entry of the org (source `override`), the org's `semrushWorkspaceId` (source `org`). Two guards keep a misconfiguration from widening what a brand reads: a brand sub-workspace that equals the org's own workspace is not the brand's (the Serenity surfaces reject it with 409; Elements routes use `invalidRequest`); it is read as the org's shared workspace; and the override applies only while the org has no `semrushWorkspaceId` of its own. Once the org has one, the override is ignored and a one-time warning (`seo-workspace-override-redundant`) says to remove the entry from `workspace-resolver.js`.

**The brand boundary is ours, not Semrush's.** Semrush authorises per user (the calls carry the caller's own IMS token), but a user's Semrush identity can see every project of a shared workspace. So in a workspace the brand does not own (source `override` or `org`) the server-side project selection is the ONLY thing separating one brand's projects from another's: only projects whose domain is one of the brand's hosts are selectable (`scope.projectsLimitedToBrand: true`). The match (`matchesBrand`, `src/support/seo/project-scope.js`) is an exact host match with `www.` stripped, not a suffix match, so a brand project on a subdomain such as `blog.example.com` for brand host `example.com` is hidden in a shared workspace (fails closed: not listed, not defaulted, 404 `projectNotAllowed`) until that subdomain is added as an active brand URL. On the brand's own sub-workspace every project with data is selectable.

Consequences worth knowing when debugging: on a shared workspace `portfolio` never reads a workspace-wide Dashboard answer. Each metric's element is requested once per selectable project with the top-level `project_id`, in parallel, for at most the first 10 in upstream order, with a `projectsCapped` entry in `errors[]` (block `snapshot.projects` or `trend.projects`) when more exist. For `view=trend` this is because the Dashboard lines carry no project id, so a series cannot be attributed to a brand by its legend (which can collide across brands); for `view=snapshot` it makes the brand boundary what is requested instead of what is filtered, and is faster cold, since each call computes one project. A snapshot row that is not of the project its call asked for is dropped. Only a workspace the brand owns is read workspace-wide, once.

**Time budget.** The whole request answers within 22 s of its arrival at the gateway (`requestTimeEpoch` / `timeEpoch` of the Lambda event, clamped to `[handler start - 22 s, handler start]`; `src/support/seo/time-budget.js`), because the ABV caller aborts at 26 s and must receive the typed `upstreamTimeout` instead. A cold start and the auth wrappers therefore come out of the same 22 s. The brand load, the promise-token exchange, each Users API metadata GET and each element POST get `min(20 s, 22 s - elapsed)`, are never retried, and are not started at all when less than 1.5 s remains (504 `upstreamTimeout`; an optional leg becomes a null block with an `errors[]` entry, a required one fails the request). The exchange and the brand load cannot be aborted, so they are raced against their budget and left to settle on their own. Error logs carry `preHandlerMs`, the time between arrival and the handler, when it is not zero. A workspace with more projects than the project walk reads (1000) is flagged `scope.projectsTruncated` and logged once per workspace per process (`seo-projects-truncated`). The FACS capability `llmo/can_view` is a route-level gate that the integration suite does not exercise (its seeded orgs are in `FACS_EXCEPTION_INTERNAL_ORGS`).

### S2S brand markets read (`GET /v2/orgs/:spaceCatId/brands/:brandId/markets`)

A separate, S2S-authenticated route reads a brand's markets straight from the `brand_to_semrush_projects` table (`BrandSemrushProject.allByBrandId`), bypassing the IMS-gated `/serenity/*` surface above entirely. It exists for consumers that need a brand's configured markets without an IMS user token — DRS is the first caller. The response is `{ markets: [{ region, languageCode, geoTargetId }] }`; a row whose `geoTargetId` isn't a whole country, or whose `languageCode` is blank, is skipped rather than mislabeled.

This differs from `GET /serenity/markets` in three ways: it carries no live/draft `status` (that only exists in the upstream Semrush listing, which this route never calls), no `siteId` (the market-mirror Site link is a `/serenity/*` concern), and it only ever reports whole countries (the flat table has no sub-national representation; the IMS-gated route resolves markets live from Semrush, but it lists country projects only, see "Live geography and sub-national projects" below). Soft-deleted (`deletedAt`) rows are excluded.

### Live geography and sub-national projects (LLMO-10149)

Spec: `mysticat-architecture/products/abv/abv-sub-national-markets.md` (sections 7.2 and 7.7).

- Every user-token project read carries an additive `live` object, built from the Semrush read of that request: `GET .../serenity/markets`, `GET .../serenity/markets/{geoTargetId}/{languageCode}`, and the project list, detail, create and update answers. It holds `locationName` (Semrush `location.name`), `countryCode` (`country.code` in upper case), `languageCode`, `kind` (`country` or `subnational`) and `geoTargetId`. The top-level `geoTargetId` and `languageCode` keep their meaning (markets: the Semrush read; projects: the mapping row). New code reads geography only from `live`.
- `kind` follows decision D14. A positive `location.id` decides by the country lookup on the ID. A null ID with the Google name of the project's country, or with no name, is a country project. Any other null-ID project is looked up by its exact name in the Semrush location search (`GET /v1/locations`, user token, cached for one hour in `location-search.js`): an exact match of type `country` in the project's country is a country project; any other type, or no match, is sub-national. The exact match prefers an item in the project's country; an item that carries no country can also match, but an item in another country never does. Semrush UI projects keep `location.id: null`, so a null ID never makes a sub-national project read as its country.
- Only a lookup that can change the result is made. On a slice, an undecided project is looked up only when it is older than the oldest project already decided as a country project there. The bulk prompt routes, finalize and prompt import look up only the slices their inputs address, so a request that names every project by `semrushProjectId` makes no location search. Callers that share an in-flight search ask again with their own token only after a `401` or `403`.
- `GET /serenity/markets` lists country projects only. `buildSliceProjectMap` and the slice path of `resolveProject` give sub-national projects no `(geoTargetId, languageCode)` entry: they are reachable only by `semrushProjectId`.
- A failed location search on the markets list and the project routes keeps today's error mapping (`mapError`): a `401`, `403` or `409` from Semrush answers that status, and other upstream failures answer `502 serenityUpstreamError`. Bulk prompt create, bulk delete, finalize and prompt import fail only the rows whose slice it leaves undecided. The project create answer, `market` bodies included, then takes `live` from Semrush's answer to the create (for a resumed or adopted project, Semrush's read of it) when that answer has the location name, country and language, and otherwise omits it (LLMO-10151).
- Prompt usage and default model selection count every project, sub-national included, without a location search (`listProjectSlices`).
- The Semrush location search answers `{status, action, result: {locations: [...]}}` (checked live on 2026-11-20); `location-search.js` reads `result.locations` or a bare array. Any other body is a `502` and is not cached. A cache hit refreshes the entry, so the cache (at most 1,000 entries) evicts the least recently used one.

### Sub-national project create and location search (LLMO-10151)

Spec: `mysticat-architecture/products/abv/abv-sub-national-markets.md` (section 7.3). Everything here is off until the LaunchDarkly flag `FT_LLMO-7548` is on for the organization. The API evaluates it with the organization context of the LLMO UI (`key` = the SpaceCat organization ID of the path, `identityProviderId` = its IMS org; `subnational-markets-flag.js`), so one targeting rule serves both. A LaunchDarkly failure reads as off.

- `GET /v2/orgs/:spaceCatId/serenity/locations?q=` searches Semrush (`GET /v1/locations?q=&filter_engine=google`) with the caller's token and answers `{items: [{id, name, type, countryCode}]}`. Same organization and access checks as `/serenity/languages`; then 404 while the flag is off; `q` must have 2 to 100 characters after trimming. Items without an ID or a country are left out. Results are cached for one hour per text (`location-search.js`).
- `POST …/serenity/projects` accepts `geoTargetId` instead of `market` (exactly one of the two). Flag off, both fields, or a value that is not a positive integer: 400 `invalidRequest` with `fieldErrors.geoTargetId`. The ID is checked with `GET /v1/locations?id=` through the same cache (`resolveCreateLocation`, `create-location.js`): Semrush answers it with the location and its parents, so the item with the requested ID is taken; an unknown ID gets a Semrush 400, logged (Semrush code and message, at most 200 characters) and answered as 400 `unknownLocation`; another Semrush failure keeps today's mapping (a Semrush 401, 403 or 409 answers that status, other failures `502 serenityUpstreamError`) and creates nothing.
- A country ID (`marketForGeoTargetId`, for example 2840) is rewritten to its ISO-2 `market`, so the create is exactly the `market` create.
- Any other location is passed to `handleCreateMarketSubworkspace` as `subnationalLocation`. Semrush gets `country_code` (the item's, lower case), `location_name` (the exact item `name`, D7) and `location_id`; the mapping row stores the ID as `semrush_location_id`. The default name is `<COUNTRY>-<first segment of the name>-<language>` (D11, for example `US-Iowa-en`), prefixed with the brand name in a shared workspace. No project is looked up by location in Semrush (no draft adoption by location, D16), and no starter prompts are generated: location-aware suggestions come later (LLMO-10209). The mapping rows allow one live project per brand, location and language (`uq_brand_to_semrush_slice_live`), so the create first reads the brand's live rows and answers 409 `sliceExists` before the Semrush create (only the location ID check runs first) when another project holds this location and language; the project a held create resumes does not count.
- Because no project is found again by its location, a sub-national create that fails after Semrush made the project keeps its `operationId` receipt as `failed`, marked `held`, with the project ID (`holdCreateProjectOperation`, which logs each hold with its project). A retry with the same `operationId` and body claims that receipt in place and resumes the project (`resumeProjectId`, `readRecordedProject`) instead of creating another; a failed claim answers 503 and leaves the receipt held. The receipt is already marked `held` when Semrush returns the project (`checkpointCreateProjectOperation`), so a create that is interrupted (for example a Lambda timeout) is resumed the same way once its 15-minute lease lapses, and a resume that stops is resumed again. The same `operationId` with another body answers `409 idempotencyConflict`. The receipt is released, as before, for `market` bodies and country IDs (location adoption), for a recorded project that Semrush no longer has (`recordedProjectGone`), and for a fresh create whose mapping write was refused (the create deleted its new project). A held receipt expires with its key after 24 hours. A `geoTargetId: null` is treated as absent.
- The allowed location types are the `ALLOWED_LOCATION_TYPES` setting in `location-search.js` (D1; `null` = every type). The two Semrush calls can name one location differently (Iowa is `state` by `q` and `region` by `id`), so a restricted list must name both.
- The create answer takes `live` from the read after the create; when that read gives none, from Semrush's answer to the create (when it carries the location name, country and language); otherwise it omits `live`.

## The onboarding flow

V1 `POST /serenity/markets` writes a row after upstream create, the main-brand benchmark invariant, and an async publish start. A conflicting publish leaves the project staged and still writes the row instead of deleting the project. The `findBySlice` 409 gate runs before upstream creation:

```
1. validate body                                  -> 400 on missing/invalid fields
2. resolveLocation(market) via iso-3166           -> 400 on unknown market
3. findBySlice(brand, geoTargetId, languageCode)  -> 409 if a row already exists
4. resolveLanguageId(languageCode) via cached     -> 400 if language not in catalog
   `/v1/languages`
5. POST /v1/workspaces/{ws}/projects              -> 502 envelope on upstream error
6. PATCH .../projects/{pid} {type, primary_url}   -> best-effort; failed PATCH logs divergence
7. ensureOwnBrandBenchmark + assertMainBrandBenchmark (DRAFT view)
                                                   -> 502 `mainBrandBenchmarkInvariant`,
                                                      no row written, orphan project
                                                      deleted best-effort
8. POST .../aio/publish (202 accepted, 409 pending) -> non-conflict error deletes project best-effort
9. BrandSemrushProject.create({...})              -> 201; published:false, publishPending:true
```

Step 6 cannot be folded into step 5. A failed PATCH is logged but does not block the project.
A project carries two URL-ish fields: `domain`, which must be a bare FQDN (a path is a hard 400, and the upstream folds
whatever is sent to the registrable domain), and `settings.ai.primary_url`, which is the
URL the project actually **tracks** and accepts a subdomain, a subpath, or both. Create
**ignores** `primary_url` — sent in the create body it comes back as the apex, whatever
spelling went in — so it can only be set by a PATCH, and that PATCH must land before the
publish or the value stays in draft. `primary_url` is sent flat (`{type: 'ai',
primary_url}`, the shape `model.ProjectUpdateRequest` declares) and read back nested at
`settings.ai.primary_url`. Without it, a brand whose site is `nba.com/kings` is recorded
against the whole of `nba.com`.

Step 7 is a blocking invariant (LLMO-7421), not enrichment: the project must carry exactly
one `main_brand: true` benchmark before it is allowed to publish, or Brand Presence has no
customer baseline to score against. `ensureOwnBrandBenchmark` creates the benchmark flagged
when none exists, and deletes-then-recreates-flagged an existing unflagged own-domain match
(the flag can only be set at create, never by a PUT); `assertMainBrandBenchmark` then reads
the DRAFT view and requires the count to be exactly one, throwing `MainBrandBenchmarkInvariantError`
(502, code `mainBrandBenchmarkInvariant` — see Error envelopes below) otherwise. Checked only
pre-publish, never post-publish: Semrush publishes asynchronously (a 202 with the project
transitioning to `live` in the background, no completion webhook), so a published-view read
taken immediately after step 8 would race that transition and could fail spuriously even on
success.

**Orgs without `serenity_v2`** keep the behaviour from before WP 1 P1b: the row is written best-effort and never fails the request (a duplicate-slice race or a storage failure is logged and swallowed). On market create it is saved right after the project is created and the Site is resolved, before the later steps, so a failure in a later step cannot leave a project without its row; the same row is written again at the end, which also fills a Site that resolved only later and recovers an early write that failed. A failed write is retried once; an incomplete slice or a write that still fails is logged under `SERENITY_MAPPING_ROW_WRITE_FAILED`. It carries the workspace and Site whenever they resolve; a missing one is logged with the stable key `serenity.mappingRow.missingColumns` (`organizationId`, `brandId`, `semrushProjectId`, `missing`), and a row held by another brand or workspace with `serenity.mappingRow.ownershipConflict`. None of the refusals below apply to them. An unreadable `serenity_v2` flag counts as off on these write paths (`serenity.mappingRow.flagUnreadable`); this is deliberate (16 Nov 2026 decision, option A): a flag outage must never refuse a create of an org that is not on v2, at the cost that a v2 org may get a best-effort row during the outage. Request paths that already resolved the workspace, and queued activation jobs (stamped by the runner at enqueue), use their fail-closed read instead. A row held by another brand is never moved by this path (brand moves go only through `wrpc_reassign_semrush_project`), and a row whose current state cannot be read is inserted only when absent. Monitoring: `serenity.mappingRow.missingColumns` should trend to zero before P1c (each hit names the org and the missing column: fix the org's Site or workspace binding); `serenity.mappingRow.ownershipConflict` needs a look at the named project (reassign or fix the row); `serenity.mappingRow.flagUnreadable` points to a feature-flag read outage. **Orgs with `serenity_v2`:** the project row is written right after the project is created or adopted, before the benchmark check and publish. It always carries the workspace that holds the project and the market's Site (WP 1 P1b). The Site is a supplied `siteId`, or it is found or created for the tracked url only once the project exists. On market create, if no workspace or Site can be resolved, the write is refused (409) and a just-created draft is deleted (O7). On brand create, a tracked url that can never become a Site of the org (not public, no identity, or a Site of another org) is refused with 400 `siteUnresolved` before any Semrush write; a Site lookup that still fails after provisioning returns 503 with the `provisioningPending` recovery envelope. If create fails, no row is written; if the benchmark invariant fails, the draft row stays and is adopted on retry. An accepted or conflicting publish start preserves the staged project and row, but **does not mean the edit is live**: the 201 response carries `published: false` and `publishPending: true`; the operator must finalize and observe `publishStatus: done` before claiming publication. Other publish-start failures still trigger best-effort cleanup. The initial slice 409 gate prevents duplicate projects on retries.

V2 persists the complete brand, project, workspace and locale mapping immediately
after project creation or draft adoption, before URL configuration, generation,
benchmark validation or publication. A benchmark failure can therefore leave a
mapped, unpublished draft. The mapping establishes ownership, not completion.
Retries retain and reuse that draft rather than treating its mapping as proof
that it is published.

A definite mapping rejection compensates only a newly created draft. Adopted
drafts are never deleted. For a newly created draft, an uncertain mapping
acknowledgement or failed cleanup returns `projectMappingReconciliationRequired`
with the workspace/project identity;
reconcile that state before retrying creation. A sub-national `geoTargetId` project
create is the exception: a retry with the same `operationId` and body resumes the
kept project, and its message says so. Neither case proceeds to downstream
configuration, generation or publication without acknowledged mapping persistence.

**`siteId` is authoritative over `brandDomain` (LLMO-6405 Phase 2).** A market created from an already-onboarded URL can send `siteId` (the SpaceCat Site UUID) instead of, or alongside, a raw `brandDomain`. When `siteId` is supplied, its resolved Site identity is **always** used for the project's Semrush URL values — even if the request also carries a `brandDomain` that differs from it; a mismatch is the normal, intended shape (most brands have markets on Sites other than their apex domain) and is never compared or rejected. `brandDomain` is consulted **only** when no `siteId` was supplied. The server derives **both** Semrush URL values from the resolved Site's `base_url` in one read (`resolveSiteIdentity`): the project `domain` (bare host, the same normalization as every other brand→domain derivation) and the project's tracked `primary_url` (host + path, scheme-less to match the stored upstream form). They come from one read so the two can never describe different URLs; a supplied-but-unresolvable `siteId` is a hard 400, regardless of whether a `brandDomain` was also supplied — it never silently falls back. `primary_url` is always derived server-side and never read from the request body. At least one of `siteId`/`brandDomain` is required. A supplied `siteId` also makes the post-201 mirror link **that** Site directly (skipping the domain→Site find-or-create — see below); the linked `siteId` then surfaces on the market DTO (`GET /serenity/markets[/:slice]`). The controller resolves identity through `resolveMarketIdentity` before invoking the child-workspace handler with the derived domain and primary URL. The handler's narrowed data access does not re-resolve Site identity. When `siteId` is absent, the raw `brandDomain` is used.

## Delete-market semantics

`DELETE /serenity/markets/:geoTargetId/:languageCode` removes a slice from the brand. Upstream support was verified 2026-05-28 against `www.semrush.com`:

```
OPTIONS /v1/workspaces/{ws}/projects/{pid} → 405, allow: DELETE, GET, PATCH
DELETE  /v1/workspaces/{ws}/projects/<bogus> → 404 {"message":"not found"}
```

Ordering (mirrors the create flow in reverse):

```
1. findBySlice(brand, geoTargetId, languageCode)  -> 204 if no row (idempotent)
2. transport.deleteProject(ws, upstreamProjectId) -> 204 on success
                                                   -> treat upstream 404 as success
                                                   -> 502 envelope on non-404 failure (row stays)
3. row.remove()                                    -> 204 on success
                                                   -> 500 on failure (operator retries; step 2 idempotent)
```

The DELETE is **not soft**. The UI must confirm with the user before invoking — the linked upstream project (and all its prompts) is permanently destroyed.

**Orphaned-site cleanup (LLMO-6405 R12).** Each delete handler captures the removed market's linked `siteId` (from the mapping row, before the row is removed/tombstoned) and returns it. The controller then reference-counts the brand's remaining LIVE mapping rows: when **zero** remaining markets point at that `siteId` **and** it is not the brand's primary site (`brands.site_id`), the `brand_sites` `type='serenity'` link for it is deleted (`unlinkMarketSiteIfOrphaned`) so a site that no longer backs any market is not left orphaned. The **Site entity itself is never deleted**; only the link is removed. Best-effort: any failure (including an unresolvable primary-site lookup, which fail-safes to *skip* the unlink) is logged under `SERENITY_MARKET_UNLINK_FAILED` and never fails the 204. The brand's primary site is never unlinked here.

## SpaceCat Site mirroring (`brand_sites`)

For backwards compatibility and integrations, every Semrush market (project) is mirrored as a SpaceCat **Site** on our side. The domain model is the key thing to hold onto:

- A **brand is a shell** with **no domain of its own** — like its Semrush sub-workspace. **Each market has its own primary URL/domain**, and that URL maps to a single Site. `sites.base_url` is globally unique over the **whole URL including its path**, so one host can back several Sites: in prod 440 of 12,926 sites carry a subpath, and `nba.com` coexists with `nba.com/kings`, `/knicks`, `/lakers` and `/timberwolves` as five distinct rows. A brand whose markets span distinct URLs therefore owns several market Sites. Site lookup is by the full identity (host + path) for exactly this reason — resolving by host alone silently returns the root site for every subpath sibling.
- The Site is linked to the owning brand via a **`brand_sites` row tagged `type='serenity'`** (`src/support/serenity/site-linkage.js` → `ensureMarketSite`; the marker names the owning feature, not the provider). The marker is load-bearing:
  - **`syncBrandSites` preserves it.** That function rebuilds `brand_sites` from `brand.urls` on every brand edit (delete-all-then-reinsert). A market's domain is generally **not** in `brand.urls`, so an unmarked row would be silently deleted on the next edit. The marker excludes these rows from the delete and keeps their type from being downgraded on re-upsert.
  - **`mapDbBrandToV2` excludes it.** A market's domain is not a brand URL, so `type='serenity'` rows never surface in the brand V2 response (`urls[]` / `siteIds`). Integrations resolve them via the `sites` / `brand_sites` tables directly.
- **Lifecycle:** the market Site (+ link) is ensured wherever a **market** is provisioned — a **brand create that supplies a market** (that market's domain), an **already-active brand's activation** (the activated markets' domain), and **market creation in the resolved non-root workspace**. A **bare** brand create (no market — the LLMO-6405 default) and a **pending** brand's sub-workspace-only activation mirror **no** market Site; the brand's own primary site is recorded as `brands.site_id` from the selected `baseSiteId` at create. When a market create supplies a **`siteId`** (LLMO-6405 Phase 2), `ensureMarketSite` links **that** Site directly (skipping the domain→Site find-or-create) and the linked `siteId` is written onto the market's mapping row (`linkSiteToLiveRows`). The Site is **never auto-deleted** — market **deletion removes the `brand_sites` link** when the deleted market was the last live one on that (non-primary) site (R12; see Delete-market semantics), leaving the Site itself in place. A market-mirror site's **`baseURL` is immutable at the API**: a `PATCH /sites` that changes it is rejected (the domain is the Semrush project anchor; `isSemrushMarketMirrorSite` gates the guard).
- **Best-effort, except on active-brand activation:** on the brand-create and market-create paths of a `serenity_v2` org the Site itself is required: it is resolved before the project row is written, and a market without one is refused (O7, WP 1 P1b). Only the `brand_sites` link written afterwards is best-effort, so a link failure is logged and swallowed (never fails a live market). On an **already-active brand's activation** (reactivation) the site mirror is part of the all-or-nothing success gate — if the markets are live but the mirror fails, the brand is not marked fully-succeeded and returns **207** (it stays `active`, never downgraded; see Activate below). `Site.create` uses `deliveryType: 'other'` (not an AEM target).

## Activate / deactivate (v1 brand lifecycle)

V1 project operations require `brands.semrush_sub_workspace_id`. An absent
pointer means unprovisioned, never root-level project access. V2 uses project
mapping identity and refuses these brand-level lifecycle operations.

`POST /serenity/activate` provisions a v1 brand's sub-workspace. There are two
paths, keyed on the brand's current status (LLMO-6405):

**Ordinary pending approval → sub-workspace-only.** Without `completeOnboarding`,
activating a *pending* (draft) brand only
ensures its Semrush sub-workspace (the active-brand anchor) and flips the brand
`active` — **HTTP 200 with an empty
`markets[]`**, no project, no Site mirror. Markets are Semrush projects the user
adds afterwards from the Markets tab (the wizard's approve sends an empty body).
Any `markets` / `brandDomain` / stash on a pending brand is **ignored for
provisioning** — the brand is anchored by its primary site (`brands.site_id`, set at
create). If the sub-workspace is ensured upstream but the `active` flip fails to
persist, the brand stays `pending` and returns **502 `serenityActivationIncomplete`**
(idempotent to retry — the sub-workspace 409s on the next attempt).

**Slack pending completion → workspace and projects.** A brand stamped on create
with `created_by = 'llmo-slack-onboarding'` may send `completeOnboarding: true`.
This requires an existing primary site, `brandDomain`, and 1–50 explicit
market/language pairs. The existing customer controls supply these and the
`generatePrompts` choice. The full path waits for workspace readiness, provisions
and confirms every selected project, and links the **original primary site by id**,
without resolving a replacement from the caller's URL. It persists active status
only when project provisioning and site linking succeed. Partial failure returns
502 `serenityActivationIncomplete` and leaves the draft pending; retries reuse
confirmed-live projects. Prompt generation and data collection may remain asynchronous.
Other brands cannot opt into this Slack-specific mode (400).
Re-running Slack onboarding for the same pending brand preserves its authenticated
completion hand-off. Recurring prompt-suggestion schedules wait for an active primary brand;
that intentional pending state is not a schedule-registration failure.

This route is the only route that promotes an existing pending brand to `active`
while serenity is active for it. The legacy promotion routes —
`POST /v2/orgs/:spaceCatId/brands/:brandId/activate`,
`PATCH /v2/orgs/:spaceCatId/brands/:brandId/status` with `status: active`, and
`PATCH /v2/orgs/:spaceCatId/brands/:brandId` with `status: active` — do not
provision a sub-workspace, so they refuse such a brand with **409
`serenityActivationRequired`** and leave it `pending`. LLMO onboarding skips its
initial-brand write when the same-name brand is such a pending brand, so onboarding a
site does not promote it either. The two differ when the serenity flag cannot be
read: the legacy routes do not refuse the brand, while onboarding skips its brand
write. Serenity-off brands keep activating through these
paths unchanged.

**Already-active brand → body-driven market provisioning (reactivation / onboarding
API).** For a brand that is already `active`, the body's markets are provisioned:

```
1. ensure the sub-workspace ONCE for the whole batch (create + settle, or re-grant)
2. for each market (from the body; empty + a resolved brandDomain -> one US/en
   fallback project): create-or-resume a draft project, attach models + generated
   topic prompts, resolve/repair the own-brand benchmark and require exactly one
   `main_brand: true` benchmark (LLMO-7421, blocking — see The onboarding flow,
   step 7) + brand URLs + competitor benchmarks, then start async publish (202)
   and bounded-confirm its *new* attempt as `done` before treating it as live.
   Running, failed, timed-out, unreadable, or an older `done` are not live.
3. mirror every confirmed-live market as a Site + brand_sites row (type='serenity')
4. the brand is NEVER downgraded — a partial failure returns 207 Multi-Status
   while the brand stays active.
```

All markets in one activate batch share the single resolved `brandDomain`, so they
collapse to one Site mirror. (Distinct-domain markets under one brand are not
produced by this path today; if that changes, the site-link step must require a
linked Site per distinct market domain.)

- Body: `{ completeOnboarding?, brandDomain?, primaryUrl?, brandNames?, brandDisplayName?, generatePrompts?, markets?: [{ market, languageCode, name? }] }`. Fields remain optional for ordinary approval; Slack completion requires the fields described above. For an active brand, `markets` is **capped at 50** (400 above that); an empty `markets` with a resolved `brandDomain` provisions one `US`/`en` fallback project; a body that resolves no markets and no `brandDomain` is a no-op re-ensure.
- **No stash-driven provisioning (LLMO-6405, SITES-49448).** No activation path derives projects from `brands.pending_semrush_provisioning`; Slack completion supplies them explicitly. Activation no longer reads OR clears the stash — the column is a deprecated, unwritten remnant, slated for removal once existing legacy drafts drain (serenity-docs post-GA cleanup).
- Response: **200** — ordinary pending approval, successful full Slack completion, or fully-succeeded active reactivation. **502 `serenityActivationIncomplete`** — pending full completion with incomplete project/site linking, or any pending approval whose `active` flip did not persist (stays `pending`, idempotent retry). **502 `subworkspaceCreationFailed`** — a readiness check observed a terminal sub-workspace status; deactivate the brand before retrying activation. **504 `subworkspaceCreationTimeout`** — the sub-workspace remained transient through the bounded readiness poll. **207 Multi-Status** — an *already-active* brand re-supplying markets where ≥1 fails; never downgraded, stays `active`.
- Terminal primary-site write conflicts return **409**, retaining the prior brand status and confirmed upstream market results: `serenityActivationSiteConflict` for legacy/current primary-owner collisions, or the typed `shared_sites_not_enabled` / `shared_site_not_eligible` policy error. These are corrective-action failures, not successful reactivations or blind-retry `502` responses. This classification does not add pre-vendor reservation or compensate markets already provisioned; that recovery remains separate rollout work.
- Idempotent: an existing market returns 409 `sliceExists` and counts as live only when its latest async status reads `done`; a project with unpublished updates is re-published. A 202 alone never qualifies a market for the site mirror or fully-succeeded response. An already-active brand is not downgraded if confirmation is pending; it receives 207 with each market's `publishStatus`.

`POST /serenity/deactivate` leaves a v1 brand unprovisioned:

```
1. decommission the sub-workspace: delete EVERY project
2. clear `brands.semrush_sub_workspace_id` (disconnect; project operations require reactivation)
3. set brands.status = 'pending'
```

**Caveats operators must know:**
- **Deactivate is destructive, not a pause.** It deletes every project in the sub-workspace (all markets, prompts, benchmarks, competitors). There is **no stored market memory**: a later activate must re-supply the markets and rebuilds everything from scratch. Reactivation does NOT restore the prior data.
- **The sub-workspace shell is never deleted.** Production never deletes a sub-workspace (Rainer, PR #2812 review — Semrush CS is the only party that ever deprovisions a workspace shell). Deactivate empties every project and leaves the shell in place. There is no allocation to reclaim: a brand's sub-workspace is created without a `resources` payload and nothing transfers units onto it (see **Sub-workspace resource allocation** below). `SERENITY_ALLOW_WORKSPACE_DELETE` (unset — off — in every deployed env) gates only the raw `deleteWorkspace` transport primitive, used solely for test/smoke-cleanup — no production lifecycle path calls it or branches on it.
- **`status = 'pending'` is overloaded.** A deactivated brand and a never-finished onboarding both read `pending`; downstream consumers cannot distinguish "off by choice" from "incomplete" on status alone.
- **IMS-user only.** activate/deactivate (and all `/serenity/*`) require an IMS user token; a non-IMS S2S consumer is refused (401). There is no backend/automation path to activate a Semrush brand today.

## Async provisioning

The sub-workspace for a brand is created by the `serenity-provision-workspace` worker rather than
inline in the request. The request mints an attempt (`semrush_provisioning_status = 'pending'`) and
enqueues hop 0; each hop does at most one create-or-adopt call and one status poll, and never sleeps
in-Lambda.

- **Hops and ladder.** A workspace that is not ready yet makes the hop enqueue a new job with a
  delay of 5s, 10s, 20s, 40s, 80s (`computeProvisioningBackoffSeconds`), carrying the candidate
  forward in the job metadata.
- **Depth cap.** `MAX_PROVISION_REQUEUE_DEPTH = 5`. The hop at depth 5 that still sees "not ready"
  fails the attempt instead of requeuing (`failed` plus a sanitized `semrush_provisioning_error`).
- **Stand-downs.** Every write is an attempt-id compare-and-set; a worker that no longer owns the
  attempt returns `{ provisioningStatus: 'superseded', reason }` and leaves the row alone.
- **Staleness reclaim.** A `pending` attempt older than 10 minutes is presumed dead. There is no
  scheduled sweep: the next provisioning request reconciles it to `failed` and starts a new attempt;
  inside the window it gets `409 semrushProvisioningInProgress`.
- **Recovery.** Back-date `semrush_provisioning_started_at` past the threshold after inspecting (not
  clearing) `semrush_provisioning_candidate_workspace_id`. See the operator runbook
  [llmo-8443-async-provisioning.md](runbooks/llmo-8443-async-provisioning.md), which also lists
  every `superseded` reason and the `Mysticat/SerenityProvisioning` metrics.

## Prompt id semantics

`SerenityPrompt.semrushPromptId` is the upstream prompt UUID. The name carries the `semrush` prefix because the value genuinely IS Semrush's identifier — pretending otherwise (calling it `id`) would be misleading. The id changes whenever the prompt is re-created upstream (which happens on every PATCH — see `handleUpdatePrompt`); clients should refetch after a PATCH and use the new id.

## Error envelopes

| Status | Shape | Trigger |
|---|---|---|
| 400 | `{ error: "missingFields" | "invalidRequest" | "unknownMarket" | "unknownLanguage", message, ... }` | Validation failure (incl. non-UUID `:brandId`, missing required GET filters) before any upstream call |
| 404 | `{ message: "Organization has no semrush_workspace_id" }` or `{ error: "marketNotFound" | "promptNotFound" }` | Missing workspace, no `BrandSemrushProject` row for the slice, or upstream prompt id not in the slice |
| 409 | `{ error: "sliceExists", message }` | `findBySlice` returned a row before the upstream call |
| 502 | `{ error: "serenityUpstreamError", message }` | Upstream returned a non-2xx; provider-specific detail is logged server-side, not echoed to the client |
| 502 | `{ error: "subworkspaceCreationFailed", message }` | A readiness check observed a TERMINAL sub-workspace status and failed fast rather than polling to the timeout (LLMO-7352). The terminal set is `creation_failed`, `creation failed`, `failed`, `error`, `invalid subscription`, matched after trimming and lower-casing, and is shared with the family-adoption filter so the two cannot disagree. Waiting does not recover it -- the workspace must be re-created; deactivate the brand before retrying activation |
| 502 | `{ error: "mainBrandBenchmarkInvariant", message }` | LLMO-7421: market create/publish blocked because the project's DRAFT benchmark state does not carry exactly one `main_brand: true` benchmark (see The onboarding flow, step 7). Retryable — a retry re-attempts the ensure/repair. |
| 504 | `{ error: "subworkspaceCreationTimeout", message }` | A sub-workspace remained in a transient state through the bounded readiness poll |
| 500 | `{ message }` | Unexpected error; logged with stack via `log.error` |

Upstream failures surface as one of two typed errors, both carrying the upstream `status` and `body` for server-side logging and both classified by `isSemrushTransportError` (`src/support/serenity/errors.js`): **`ProjectEngineApiError`** (from the shared `@adobe-aem-sites/spacecat-shared-project-engine-client` facade) for Project Engine calls, and **`SerenityTransportError`** (`src/support/serenity/rest-transport.js`) for the User Manager and brand-topics calls. On a Project Engine no-HTTP-response failure (timeout / network / missing-token 401) the original throw is carried as `.cause` and unwrapped at the error→HTTP seam so auth stays 401 and timeouts stay 502. The 502 envelope deliberately does not echo provider details.

## Observability (Splunk)

Outbound calls to Semrush, plus the controller's 502/500 paths, ship to Splunk (index `dx_aem_engineering`, sourcetype `dx_aem_sites_spacecat_backend_<env>`, `service=api-service`). Coralogix has been retired platform-wide; use Splunk (or CloudWatch as a fallback). To verify a deploy after changes, run this SPL:

```spl
index=dx_aem_engineering sourcetype=dx_aem_sites_spacecat_backend_<env> service=api-service "semrush" | head 50
```

`SERENITY_MARKET_PRIMARY_URL_DIVERGENCE` fires only in **sub-workspace** mode, and it is expected to be rare rather than impossible. The two provisioning paths treat a failed `primary_url` PATCH differently on purpose. The **flat** handler treats it exactly like a failed publish: the project is deleted best-effort, the error is rethrown, and no mapping row is written — so the market simply does not exist and a retry is safe. The **sub-workspace** handler cannot do that; it adopts leftover drafts, provisions a taxonomy between create and publish, and publishes quota-tolerantly, so it has no orphan-cleanup seam, and failing a whole market create because the tracked url could not be refined is worse than a market live on its apex — the state every market is in today. It therefore logs this token and continues.

What that means operationally: a market carrying this token is **live and usable**, but tracking its apex rather than its subpath. Nothing further is needed here — the `mysticat-data-service` reconcile repairs `primary_url` in place (PATCH + publish, non-destructive) on its next run, because it compares against live state. A token that keeps recurring for the same market across reconciles is the signal worth chasing.

Greppable failure tokens worth alerting on: `SERENITY_MARKET_LINK_REJECTED` (the `brand_sites.type='serenity'` migration is not deployed in the env — every market create/activate then produces a Semrush project + Site with no link), `SERENITY_ACTIVATE_LINK_INCOMPLETE` (markets live upstream but the brand stayed pending because the site mirror failed), and `SERENITY_ACTIVATE_SAVE_DIVERGENCE` / `SERENITY_DEACTIVATE_SAVE_DIVERGENCE` (upstream succeeded but the status/pointer persist failed).

### Custom-tag telemetry

Two structured events support aggregate custom-tag adoption and performance dashboards:

| Event | Emitted when | Fields |
|---|---|---|
| `serenity.custom_tag.created` | A customer-authored `category` or `tag` value is newly persisted and published | `organizationId`, `brandId`, `siteId`, `workspaceMode`, `geoTargetId`, `languageCode`, `dimension` |
| `serenity.tag_search.completed` | Every tag-search request reaches a terminal response, including authorization, feature-gate, traversal, and upstream failures | `organizationId`, `brandId`, `siteId`, `workspaceMode`, `outcome`, `page`, `httpStatus`, `durationMs`, plus optional `treeNodeBucket`, `expandedParentBucket`, `maximumDepthBucket`, and `resultCountBucket` |

`siteId` is the stable base Site identity used to join events to a normalized
domain. It can be `null` when a brand has no base Site or authorization fails
before the brand resolves. `workspaceMode` is `flat`, `subworkspace`, or
`unknown`; `outcome` is `success`, `client_error`, or `server_error`.

Count fields are deliberately bucketed (`0`, `1`, `2-10`, `11-100`,
`101-1000`, `1001-10000`, `10001+`) to keep dashboard dimensions bounded.
`durationMs` remains numeric for latency percentiles. Neither event includes
search text, tag names, tag paths, tag IDs, prompt text, or user IDs.

Expected fields in the structured log payload:
- outbound host: `www.semrush.com`
- outbound auth: `Authorization: Bearer ...` (the token itself is redacted by the platform)
- the IMS sub of the caller in the `actor` field

## Sub-workspace resource allocation

The decision and its evidence are recorded in
[ADR-008](./decisions/008-no-subworkspace-resource-carve.md).

A brand's sub-workspace carries **no AI resource allocation of its own**. It is created with no
`resources` body, and no lifecycle path transfers units onto or off it.

Semrush provisions our parent workspaces with `limits_enabled: false` on the `ai` product, which
disables product metering outright. Live-verified 2026-07-28 against the LLMO-Dev-2 parent: a child
created with no `resources` body settled to `created`, reported `projects 0/0  prompts 0/0`, and
then accepted `createProject`, prompt drafts and `publishProject`. It finished at
`projects.used: 1` against `total: 0` — upstream let it exceed a zero total outright — and both
published prompts read back in the LIVE (published) prompt view, so the publish landed rather than
silently no-op'ing.

Sizing a child up front is therefore not merely unnecessary but actively harmful. Allocation moves
via `POST .../resources/transfer`, and that endpoint — unlike the product metering — *does* validate
the requested totals against the subscription's units, terminally `422`-ing
`insufficient available units in subscription`. A carve can never grant a child a capability it
lacks; it can only fail a request that would otherwise have succeeded. In production it did exactly
that: a brand's first market-add demanded the child's project total be raised to 3 against a parent
pool that could not cover it, and the whole request died as a generic 502 before it ever reached
project creation.

The parent-pool premise was re-checked, not assumed: a manual metered-405 canary drove the real
transport against a throwaway sub-workspace and published into zero headroom, per environment
(dev/stage/prod, SITES-49206, 2026-08-17) — publish succeeded at zero headroom in all three,
confirming the premise. That interim, manual, one-time check is now retired; the **durable**
re-check is the retained disguised-405 classifier (`isMeteredQuota` / `toQuotaExceededError`,
`errors.js`) observing every real production publish continuously, backed by
`quota-alerts.js`/`allocation-metrics.js` alerting — see [ADR-010](decisions/010-durable-limits-recheck-retires-canary.md)
for why this resolves the "durable re-check" question ADR-009 left open, and
[ADR-009](decisions/009-remove-dormant-jit-allocator.md) for the original removal.

> **Removed (SITES-49206):** the just-in-time (JIT) top-up allocator
> (`SERENITY_DYNAMIC_ALLOCATION`, `resource-manager.js`, `dynamic-allocation-active.js`,
> `resource-lock.js`) and its operational surface — the "when to turn it on" flip, the
> zombie-workspace runbook, and the rightsizing sweep — have been deleted. Semrush no longer enforces
> AI limits for proxy-routed LLMO workspaces, so there is no allocation to top up, exhaust, or
> reclaim. `allocation-metrics.js` is **trimmed, not deleted** — `recordRejection` and
> `recordMeteredQuotaClassifier` stay, since the disguised-405 quota classification still uses them.
> The no-carve behaviour above is unconditional. See
> [ADR-009](decisions/009-remove-dormant-jit-allocator.md) (the removal), and ADR-007 / ADR-008
> (superseded).

## Dev environment smoke tests

After the api-service feature branch deploys to dev, exercise the surface against `https://spacecat.experiencecloud.live/api/ci`.

```bash
export API_BASE=https://spacecat.experiencecloud.live/api/ci
export ORG_ID=<dev-org-uuid>
export BRAND_ID=<dev-brand-uuid>   # MUST be a UUID; name-based lookup returns 400 on /serenity/*
export IMS=$(mysticat auth token --env dev)
```

Happy-path walkthrough:

```bash
# 1) List markets (empty for a fresh brand)
curl -s -H "Authorization: Bearer ${IMS}" \
  "${API_BASE}/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/markets" | jq .

# 2) Onboard a (US, en) slice. `name` is optional; default is `<REGION>-<language>` (e.g. `US-en`).
curl -s -H "Authorization: Bearer ${IMS}" -H 'Content-Type: application/json' \
  -X POST "${API_BASE}/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/markets" \
  -d '{ "market": "US", "languageCode": "en", "brandDomain": "adobe.com", "brandNames": ["Adobe"] }' | jq .

# 3) Bulk-create prompts in that slice. Prompts carry tags by UPSTREAM ID
#    (`tagIds`); a name-based `tags` key is rejected with 400. Resolve an id from
#    a POST /serenity/tags first (a category hangs off the `category` root).
TAG_ID=$(curl -s -H "Authorization: Bearer ${IMS}" -H 'Content-Type: application/json' \
  -X POST "${API_BASE}/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/tags" \
  -d '{ "type": "category", "name": "Product", "geoTargetId": 2840, "languageCode": "en" }' | jq -r .id)

curl -s -H "Authorization: Bearer ${IMS}" -H 'Content-Type: application/json' \
  -X POST "${API_BASE}/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/prompts" \
  -d "{ \"prompts\": [ { \"text\": \"What is Adobe Photoshop?\", \"geoTargetId\": 2840, \"languageCode\": \"en\", \"tagIds\": [\"${TAG_ID}\"] } ] }" | jq .

# 4) List prompts (filters are REQUIRED — 400 without them)
curl -s -H "Authorization: Bearer ${IMS}" \
  "${API_BASE}/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/prompts?geoTargetId=2840&languageCode=en" | jq .

# 5) Tags + models for the slice
curl -s -H "Authorization: Bearer ${IMS}" \
  "${API_BASE}/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/tags?geoTargetId=2840&languageCode=en" | jq .
curl -s -H "Authorization: Bearer ${IMS}" \
  "${API_BASE}/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/models?geoTargetId=2840&languageCode=en" | jq .

# 6) Cleanup — DELETE market handles upstream + DB row, idempotent on 404
curl -s -X DELETE -H "Authorization: Bearer ${IMS}" \
  -o /dev/null -w '%{http_code}\n' \
  "${API_BASE}/v2/orgs/${ORG_ID}/brands/${BRAND_ID}/serenity/markets/2840/en"
# Expect 204 (success or already-gone). No separate upstream/DB cleanup needed.
```

Negative-path checks worth covering: non-UUID `:brandId` → 400 `invalidRequest`; missing `geoTargetId` or `languageCode` on a list → 400; org without `semrush_workspace_id` → 404; duplicate market POST → 409 `sliceExists`.

After the walkthrough, verify Splunk has the outbound traces:

```spl
index=dx_aem_engineering sourcetype=dx_aem_sites_spacecat_backend_<env> service=api-service "www.semrush.com" | head 30
```

Expected: outbound host `www.semrush.com`, IMS sub of the caller in `actor`, no `SerenityTransportError` entries beyond the deliberate 404/409 cases above.

## Troubleshooting

| Symptom | Likely cause | Verification |
|---|---|---|
| All `/serenity/*` endpoints return `503 configurationError` with `SEMRUSH_PROJECTS_BASE_URL is not set` | The env var is missing from the deployed Lambda secrets (Vault write skipped, or a new env wasn't seeded) | `aws secretsmanager get-secret-value --secret-id /helix-deploy/spacecat-services/api-service/latest` should include `SEMRUSH_PROJECTS_BASE_URL`. Fix via `vault kv patch dx_mysticat/<env>/api-service SEMRUSH_PROJECTS_BASE_URL=https://…` then re-deploy. |
| `createSerenityMarket` 400s with `unknownMarket` for ISO codes the rest of the platform accepts (`XK`, certain reserved or user-assigned codes) | `resolveLocation` reads from `iso31661Alpha2ToNumeric`, which only carries codes with an official ISO 3166-1 numeric (`XK`/Kosovo, for instance, has none) — so the formula `2000 + numeric` can't be applied | Known limitation. Kosovo's real Google Ads Geo Target ID is `2061632` (not a country-prefix value); supporting it cleanly requires the create side of sub-national markets (LLMO-10151), which takes a geo target ID through the Semrush location search. |
| Every endpoint 500s with `Cannot read property 'allByBrandId' of undefined` | api-service was deployed before `@adobe-aem-sites/spacecat-shared-data-access` published the `BrandSemrushProject` entity | `npm ls @adobe-aem-sites/spacecat-shared-data-access` on the lambda container; needs `>= 3.67.0` |
| All endpoints 404 with `Organization has no semrush_workspace_id` | The org never had `semrushWorkspaceId` set; or the LRU cache is stale from before it was set | Wait 5 min for the cache TTL, or restart the lambda container; verify via `GET /organizations/:id` |
| `createSerenityMarket` returns 400 `unknownLanguage` | The language tag isn't in Semrush's `/v1/languages` catalog response | The cache is module-scoped and lives for 1 h; if a new language landed in Semrush, restart the lambda or wait for the TTL |
| `listSerenityPrompts` returns `total: 0` immediately after create | Semrush publishes asynchronously; the prompt isn't queryable yet | Retry after ~5 s; if still empty, check the upstream Splunk logs for a publish failure |
| Async publish returns 401 while ordinary Project Engine calls succeed | The resolved IMS access token was sent directly as `Auth-Data-Jwt`; the external gateway requires the same Bearer authentication as other Project Engine routes | Both `/aio/publish` operations must send `Authorization: Bearer ${imsToken}` and omit `Auth-Data-Jwt`. |
