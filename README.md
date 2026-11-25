# SpaceCat API Service

> Provides an HTTP API to interact with SpaceCat data

## HTTP API Doc

The API reference is built from [`docs/openapi/`](docs/openapi/) and published to
GitHub Pages by [`docs-pages.yaml`](.github/workflows/docs-pages.yaml) on every merge
to `main` that changes the spec, `package.json` or `package-lock.json`. The site is
private to repository members; open the latest
[`github-pages` deployment](https://github.com/Adobe-AEM-Sites/spacecat-api-service/deployments/github-pages)
and follow "View deployment". That page stays empty until a repository admin enables
Pages (Settings → Pages → Source: GitHub Actions) and the workflow has run once. The
old `opensource.adobe.com/spacecat-api-service` site no longer exists.

`docs/openapi/` is the source; the published site is the current rendered reference.
Its version number is read from `package.json` when the site is built; release
version bumps do not trigger a rebuild, so it can show the previous release.
`docs/index.html` is still in the repository, but it only changes when a PR happens
to commit a rebuilt copy, so it can lag behind the spec; run `npm run docs:build` to
regenerate it locally (see [Build documentation locally](#build-documentation-locally)).

### Agentic Traffic platform filters

See the [Agentic Traffic API reference](docs/llmo-brandalf-apis/agentic-traffic-api.md)
for supported platform codes, comma-separated normalization and canonical agent
filters. These filters select stored classifications; they do not authenticate
bot requests or verify signatures.

### CloudFront Log Delivery

CloudFront log delivery requires the S3 suffix `/{yyyy}/{MM}/{dd}/{HH}`.
New deliveries set it automatically. Enable and rescan validate existing matching
deliveries without modifying them. A missing or incorrect suffix produces
`DeliveryConfigurationMismatch` (HTTP 400 for enable, a failed distribution in
rescan), rather than reporting forwarding as already enabled.

Have an authorized AWS administrator correct the suffix, then retry. This
validation does not modify existing deliveries or grant additional AWS
permissions. Previously delivered flat-path logs require separate recovery;
changing the suffix does not move them.

### Organization Workspace Tree

The internal [CT-TREE reader](docs/serenity-workspace-tree.md) reads titles and
hierarchy from the organization's authoritative User Manager family. It exposes only
descendants, validates stored workspace IDs and does not add an HTTP endpoint or
activate workspace-aware project resolution.

### Organization Workspace Management

The [workspace management API](docs/serenity-workspace-management.md) lists, creates
and renames organization descendants. Viewing requires personal IMS-org membership
or verified personal internal-administrator access, LLMO entitlement and an explicit
org-level `serenity_v2` flag. Read-only administrators cannot create or rename, and
their returned workspace edit permissions are false. Creation and operation
monitoring require effective admin/owner authority on the organization's root;
rename requires that authority on the selected descendant. Creates use permanent
AsyncJob receipts, separate background workers and GET-only monitoring, without S3
storage or vendor-create retries. Receipt retention and restricted deletion must be
verified before activation; this change activates no customers.

### Project workspace isolation

V1 project operations use brand-exclusive child workspaces. V2 workspaces may
contain several brands; each brand's live project mappings define its project
allowlist, including queued CSV imports and locale-based writes. Organization
roots remain hierarchy and administration context, never project-execution targets.
Every mapping write persists project, workspace and Site identity whenever they resolve.
For orgs with `serenity_v2`, a write without a resolvable workspace or Site is refused;
market creates write it before publication and a brand create writes its initial market's
row after provisioning. Other orgs keep the best-effort write (after publication for market
creates) and log `serenity.mappingRow.missingColumns` for a missing workspace or Site.

Elements uses report-specific scoping: Brands and Content Types use project
contexts, Markets excludes unmapped projects, and Weeks, Topics and Prompts use
project filters. Brand Claims assembles offset pages from mapped project windows
and uses mapped history for HEAD availability. Workspace-level prompt-usage
snapshots require organization-wide access for v2 because their aggregate counts
cannot be attributed to individual brands in a shared workspace.

### Brand Presence Tag Filtering

The Serenity brand-presence `kpi-headlines`, `source-visibility-headline`,
`market-tracking-trends`, `sentiment-overview` and `topics` GET endpoints accept
an optional `tag` query parameter containing one complete filter-dimensions ID
(for example `tag__parent__child`, not a UUID). It is forwarded as exact
`CBF_tags` equality without changing the existing query parameters.
Market Tracking applies it to both mentions and citations for legacy weekly
and explicit day/week/month requests; it accepts at most one of `tag`,
`category`, `origin`, `source` and `type` at a time (400 otherwise).
Omit `tag` for unfiltered behavior. Metadata, citation/execution drill-downs,
and Source Visibility's brand-URL catalog lookup remain unchanged.

### Brand Sentiment Comparison

The brand-scoped Serenity `brand-presence/sentiment-overview` GET accepts
`groupBy=brand` to return percentages and raw counts per tracked brand, using
`metric=prompts` (default) or `metric=mentions`. This opt-in requires an active
brand-exclusive sub-workspace and scopes discovery and sentiment reads to the
brand's owned projects. It supports dates, model/platform, project IDs,
category/categoryId, topic, intent, origin, source, branding (`type`) and custom
tag filters. All selections apply identically to discovery and each brand's
sentiment counts. Only one of category, origin, source, branding and custom tag
may be selected at once; Semrush cannot intersect these `CBF_tags` facets.
That facet can be combined with topic and intent (OR within category/topic
selections, AND with topic and intent).
Origin, source, branding and tag use complete tag IDs; intent uses a raw intent
value. Granularity and direct region filters are rejected. Zero totals yield null percentages.
The existing time-series responses are unchanged. See the request and response
examples in [the API specification](docs/openapi/serenity-api.yaml).

### Position Tracking

`/v2/orgs/:spaceCatId/serenity/position-tracking/...` serves the Semrush SEO suite app.
These routes are not tied to a brand, but they are tied to the organization's Semrush
workspace: only the workspace linked to the organization and its direct sub-workspaces can be
used. Two routes are at organization level: `GET .../workspaces` lists those workspaces, as
far as the caller has a role in them and they have the SEO product, and `GET .../locations`
searches the locations a target can track. Every other route names a workspace in its path
(`.../workspaces/:workspaceId/...`): the SEO operations (`seo/:operation`) and campaign setup
(projects, targets, keywords, competitors, publish). A workspace outside the organization's
family is answered `404`. SpaceCat checks access to the organization and `llmo/can_configure`
on it for writes; within the family, which workspaces and projects the caller may use is
decided by Semrush per user, from the caller's own IMS token. See
[the API specification](docs/openapi/position-tracking-api.yaml).

### Prompt Citations

`GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/owned-citations`
returns `{ prompt, "owned-citations": [{ category, domain, stability, times_cited, url }] }`.
`GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/prompts/third-party-citations`
returns the same citation fields under `"third-party-citations"` instead.
Each route uses its dedicated upstream element; classification is not inferred locally.
Required query parameters are `startDate`, `endDate` (YYYY-MM-DD), and a
brand-owned Semrush `projectId` (UUIDv4). Optional, non-blank `promptText` and
`topic` select an exact prompt and topic (`CBF_topic`), respectively; both can be
supplied together or omitted for all citations in the selected scope.
The response echoes supplied filters as `prompt` and `topic`, omitting each when
its corresponding filter is not supplied. Generated response types therefore
treat `prompt` as optional; consumers must handle its absence when `promptText`
is omitted. Optional `model` (alias `platform`) takes one code (for example `search-gpt`),
a UI platform alias, a comma-separated list of them, or `all`; omit it for all models.
As with prompt executions, `endDate - startDate` must be 0 through 56 days.
Each request makes one upstream call with a 20-second timeout, no retries or
pagination, and a 5 MiB (5,242,880 bytes) upstream response limit. Oversized results
return `502` with error `promptCitationsResponseTooLarge`; narrow the date range
or filter by `promptText`, `topic` or `model` before retrying.
Interactive callers require an exchangeable `x-promise-token` and brand
`llmo/can_view`; S2S consumers require `brand:read`. The brand's own Serenity
sub-workspace is resolved server-side. No new environment configuration is needed.
See [the OpenAPI contract](docs/openapi/serenity-api.yaml) and
the upstream element references for
[owned citations](docs/semrush-element-id-reference/d9bf0ac6-24f9-4d98-a809-c0156d6636c0.md) and
[third-party citations](docs/semrush-element-id-reference/d20ff7a8-a83a-483f-9adb-c86d26126987.md).

### Custom Views

`/v2/orgs/:spaceCatId/custom-views` stores opaque JSON definitions
separately from trusted ownership, sharing, revision, and favorite metadata.
This is the single Custom Views API, replacing the unused PR26 dashboard/tile
prototype; no dashboard compatibility routes remain. Analytics endpoints are unchanged.
See [the OpenAPI contract](docs/openapi/custom-views-api.yaml) for the eight routes:
GET/POST collection, POST batch, GET/PUT/DELETE by ID, and POST/DELETE personal star.
Visibility changes use a complete JSON PUT, not a separate sharing endpoint.

The deployed storage configuration retains its legacy `S3_DASHBOARDS_BUCKET`
environment name; Custom Views use the `orgs/` namespace in that bucket.
Immutable definition revisions become visible through one conditional catalog
write; a two-view move either publishes both definitions or neither.
Updates and deletes require the loaded revision. Idempotency keys and revision
preconditions can be supplied in JSON, so the UI requires no CORS header changes.
Creation replay receipts expire after 24 hours; explicit browser-copy migration
receipts expire after 30 days, after which a new explicit copy can create another
view. Live receipts are bounded to 512 per user / 4,096 per org. Each create or
`POST /batch` (including a replacement-only widget move) consumes one receipt.
Standalone `PUT` replacements (including visibility changes) and deletes consume none.
An optional opaque `creationKey` derives a stable per-user, per-org UUIDv5 and
conditionally creates it once, including in a batch. Its used identity is committed
atomically and retained after deletion and receipt expiry; collection responses expose
only the caller's `usedCreationIds`. This lets the UI retire a starter view permanently
without storing its template or creating anything on read. The catalog retains at
most this commit's two pending identities. Before the next catalog mutation commits, prior
committed identities spill to immutable `orgs/<org>/creations/<subject-hash>/<id>.json`
markers. Reads combine the catalog snapshot with marker listings, in that order,
without writing. History has no lifetime user/org quota and does not grow the catalog.
S3 conditional-write contention retries from a fresh catalog snapshot; exhausted
attempts return `CATALOG_CONFLICT` without clearing pending identities.
Bucket lifecycle rules must not expire creation markers while the org can create views.
An optional create-only `nameConflict: "number"` atomically selects an available
`Name (2)` suffix; ordinary creates and renames still reject name conflicts. Batches
reserve ordinary names before numbering, independently of operation order.
Views are bounded to 100 per
owner / 1,000 per org. Names allow 200 JSON-encoded UTF-8 bytes and descriptions
2,000, excluding quotes. Complete metadata entries are bounded to 3 KiB and receipt
entries to 384 bytes, so both count limits fit below the 5 MiB catalog ceiling.
Unreferenced staged revisions are not automatically deleted.

Deploy and configure this API before using the UI. The UI always persists Custom
Views through this backend; there is no storage-selection flag or browser-local fallback.
There is no automatic upload, deletion, or conversion of existing local or
prototype-dashboard data. Shared organization views are read-only to non-owners;
named-recipient sharing is not supported. Personal JWT sessions and org-wide LLMO
access are required; mutations additionally require configure permission.
Non-FACS sessions use the existing legacy LLMO-administrator fallback, not
mere organization membership. Enrollment comes from the verified JWT claim and
the existing access-control helper; there is no independent flag lookup here.

HTTP integration coverage runs against the PostgreSQL/MinIO harness:
`npx mocha --require test/it/postgres/harness.js --timeout 30000 test/it/postgres/custom-views.test.js`.
It covers all eight routes, physical JSON storage, permissions, personal favorites,
concurrent revisions, replay, and atomic stale-batch rejection.

### Prompt Allowance (LLMO-6477)

The contracted prompt cap ("Y" in "X of Y prompts used") is served from a mysticat cache
(`rpc_abv_get_prompt_allowance`) and refreshed from CLAM (`GET /licenses`, for the licence and
its configured product arrangement id) and AOS (`GET /product_arrangements/{cpaId}`, for the cap).
See the [OpenAPI spec](docs/openapi/prompt-allowance-api.yaml).

* `GET /organizations/:organizationId/prompt-allowance` requires LLMO access to the organization
  and, when FACS is enabled, `llmo/can_view`.
  It refreshes only when the cache is older than the TTL, using a refresh lease and failure
  backoff. If a refresh fails, the cached value is returned.
* `POST /organizations/:organizationId/prompt-allowance/refresh` is admin-only. It skips the TTL,
  but the lease and backoff still apply. It returns `refreshed` and `reason` with
  `Cache-Control: no-store`.

| Env var | Default | Purpose |
| --- | --- | --- |
| `CLAM_BASE_URL` | unset | CLAM base URL, e.g. `https://clam-stage.adobe.io` |
| `CLAM_IMS_HOST` | `IMS_HOST` | IMS hostname for the service token |
| `CLAM_IMS_CLIENT_ID` | unset | IMS client id, also sent as `x-api-key` to CLAM and AOS |
| `CLAM_IMS_CLIENT_SECRET` | unset | IMS client secret |
| `CLAM_IMS_CLIENT_CODE` | unset | When set, uses `authorization_code` (`/ims/token/v4`) |
| `CLAM_IMS_SCOPE` | `system,CLAM_READ` | `client_credentials` scope (`/ims/token/v3`) |
| `AOS_BASE_URL` | unset | AOS base URL, e.g. `https://aos-stage.adobe.io` |
| `PROMPT_ALLOWANCE_TTL_SECONDS` | `3600` | Cache freshness |
| `PROMPT_ALLOWANCE_CLAM_TIMEOUT_MS` | `3000` | CLAM call budget (includes token) |
| `PROMPT_ALLOWANCE_AOS_TIMEOUT_MS` | `3000` | Shared budget across AOS batches |

If `CLAM_BASE_URL`, the IMS host, the client id or the client secret is missing, the endpoint is
cache-only (`CLAM_NOT_CONFIGURED`) and returns `status: UNAVAILABLE` when nothing is cached. If
`AOS_BASE_URL` is missing, a refresh of a licence with a configured product arrangement fails
with `AOS_NOT_CONFIGURED` and the cached value is kept.

### Semrush proxy (`/serenity/*`)

Market lists include an `isDefault` flag in project-workspace mode,
without changing response order. LLMO prompt writers can replace the brand-wide
default through `PUT /v2/orgs/:spaceCatId/brands/:brandId/serenity/markets/default`:
send `{ "geoTargetId": 2840, "languageCode": "en" }` to select an existing market,
or both fields `null` to clear it. Missing or half-filled pairs return 400;
unknown slices return 404. Deletion clears the default best-effort only if the
current pair still matches the deleted market, preserving concurrent selections.
Deploy the LLMO-8760 default-market migration and the LLMO-8762
`20261102144114_brands_clear_default_market_if_matches.sql` migration first:
the API requires both `wrpc_set_brand_default_market` and
`wrpc_clear_brand_default_market`. No new environment configuration is needed.

The Brand Claims response feed supports a brand-wide GET/HEAD by omitting both
`geoTargetId` and `languageCode`. GET accepts any exact execution `date` or
`latest=true` discovery; legacy HEAD still requires a Monday as `date`.
Paired market selectors retain the existing market response shape. Brand mode
uses one Elements call per page, includes live market metadata, and preserves
unknown/deleted-project rows with `market: null`. Existing byte limits remain
unchanged. See the [feed and rollout contract](docs/serenity.md#brand-claims-response-feed).

Dated GET requests accept `platform=search-gpt,chatgpt-paid` and an optional URL-encoded
`prompt` for an exact text match. Platform defaults to `search-gpt`; `all` is not supported.
Both filters apply to pagination totals and rows. HEAD and `latest=true` reject these filters.
Both response scopes expose resolved, deduplicated codes in `slice.models`; the existing
comma-separated `slice.model` string is retained for compatibility.
Exact-date and date-range GET both default to 500 rows and honor an explicit integer
`pageSize` from 1-500. Callers wanting 100 rows must send `pageSize=100`.
Platform count does not affect the limit. The response reports the effective page
size; offsets still count actual rows.
GET also accepts inclusive `startDate=2026-11-01&endDate=2026-11-05` instead of `date`.
Ranges are limited to 56 inclusive calendar days (eight weeks); wider ranges return 400.
When `date` is supplied, range bounds are ignored and the existing response shape is preserved.
Range-only responses expose `slice.startDate`/`slice.endDate` instead of `slice.date`.
HEAD still requires its existing Monday `date`; latest discovery does not accept ranges.
Interactive execution reads use the user's IMS bearer (or an exchanged `x-promise-token`
alongside the session JWT), while S2S reads retain Enterprise OAuth. A user-token failure
never falls back to machine credentials. Shared snapshot metadata keeps its existing
cache/provider authentication. V1 snapshot-backed metadata does not require a promise
token. For v2 brands, session-JWT callers must still send `x-promise-token` on
`latest=true&metadataOnly=true` reads for caller workspace validation before cache access.

Opt-in `latest=true&metadataOnly=true` discovers the latest owned project date
without downloading answers. It preserves the descriptor's market fields and omits
all `runIds`. A two-hour S3 snapshot and five-minute warm-index revalidation use
the existing Enterprise credentials, `SEMRUSH_PROMPT_USAGE_WORKSPACE_ID` execution
workspace and `S3_BUCKET_NAME`; no new configuration or DynamoDB is needed.
This daily all-model aggregate may lag responses and is not run-completion proof.
Default `latest=true` and exact-date acquisition are unchanged.

Admin-key Elements calls forward 429/Retry-After without in-process retries and
keep a cooldown per warm Lambda environment. No database, infrastructure or flag
is required; bearer-token retry behavior is unchanged. Requests and local
cooldown rejections emit client-attributed structured logs:
[operator guide](docs/serenity.md#admin-key-elements-backpressure).

Server-side proxy in front of the Semrush AIO API. See [docs/serenity.md](docs/serenity.md)
for the operator guide (auth flow, workspace resolution, error envelopes, smoke
runbook).

The [Product Analysis S00 contract](docs/specs/2026-10-05-product-analysis-s00.md)
defines the read-only surface and sanitized vendor evidence.
S06-S08 activate all four GETs: `filters`, `dashboard`, exact-product
`product-details`, and exact-prompt `prompt-details`. Compatible rankings actions
now target prompt-details; full response text remains an explicit, lazy read. See the
[Product Analysis operator guide](docs/serenity.md#product-analysis-s08) for
authorization, selectors, bounds, dates and the approved separate-notes omission.
S09's [mock-backed PostgreSQL acceptance](test/it/README.md#product-analysis-elements-fixture-ownership-and-acceptance)
covers both transport paths and real local FACS enforcement. Live deployment
acceptance remains separate.

### Build documentation locally

```bash
$ npm run docs
```

### Serve the documentation locally

```bash
$ npm run docs:serve
```

## Installation

```bash
$ npm install @adobe/spacecat-api-service
```

## Usage

See the [API documentation](docs/API.md).

### LLMO role-driven access and Semrush synchronization (LLMO-8116)

`GET /product/capabilities` with `x-product: llmo` includes assignable `roles`
alongside the capability catalog. Each descriptor contains `id`, `name`,
`capabilities`, and a provisional `semrushRole`. Brand Admin is only assignable
by admins/FACS managers; existing management authorization remains in force.

| Role | Exact capabilities (prefix each with `llmo/`) | Provisional Semrush role |
| --- | --- | --- |
| Brand Admin | can_view, can_onboard, can_configure, can_deploy, can_manage_users | role/workspace/admin |
| Brand Deployer | can_view, can_onboard, can_configure, can_deploy | role/workspace/editor |
| Brand Editor | can_view, can_onboard, can_configure | role/workspace/editor |
| Brand Viewer | can_view | role/workspace/viewer |

POST, admin provisioning, and PATCH require an exact LLMO role capability set;
partial sets, missing View, and unknown capabilities return `400` before mutation
or recipient lookup. Order and duplicates do not matter. Clients still send
`grantedCapabilities`; the DB still stores capabilities only. ASO and other
products retain their existing contracts. Legacy partial grants remain readable
and revocable but must be replaced with a complete role when edited.

The public resolver in `src/support/product-role-resolver.js` exports
`getProductRoles(product)`, `getRoleCapabilities(product, roleId)`,
`getExactRole(product, capabilities)`, and `getBestFitRole(product, capabilities)`.
Use uppercase product codes. Unsupported products return `[]` for the catalog
and `null` for resolutions; unknown roles and no-fit sets also return `null`.
Returned descriptors/arrays are independent copies. Best fit selects the largest
complete role whose **entire** capability set is a subset of the input; it never
elevates access and is not used to accept invalid writes.

**Direct-grants-only synchronization:** POST (including admin upserts), PATCH and
DELETE synchronize direct LLMO user-brand bindings. The client is initialized in
`src/index.js` by `semrushRbacClientWrapper` (like the IMS/Slack clients) via
`SemrushRbacClient.createFrom(context)` and exposed as `context.semrushRbacClient`.
For brands with a sub-workspace ID, if configuration is missing, grants/upgrades fail with an explicit `503` before
capabilities are written. Reductions and revokes persist locally first and return
an explicit cleanup error if Semrush reconciliation cannot complete. Required runtime configuration:

| Environment variable | Requirement |
| --- | --- |
| `SEMRUSH_S2S_HOST` | Required; configured HTTPS gateway origin, no hardcoded host fallback |
| `STYX_CLIENT_ID` | Required; S2S client ID from runtime secret configuration |
| `STYX_CLIENT_SECRET` | Required; S2S client secret from runtime secret configuration |
| `STYX_SCOPES` | Required; OAuth scopes |

Supply these through the existing Vault-backed `context.env` mechanism, never
source files. There is no `config/default.json` in this repository; root
`default.json` configures Renovate, not runtime behavior.

Workspace resolution uses the tenant-scoped brand's
`brands.semrush_sub_workspace_id`, never the organization's parent
`semrushWorkspaceId`. Recipient email comes from IMS Admin profile, not input.
An unresolved or deleted brand or a parent-workspace binding returns `409` before
either grant/upgrade write. For an existing active brand with no sub-workspace ID,
the local change succeeds and Semrush sync is skipped, including when client configuration
is missing. Reductions and revokes also skip sync for a resolved brand without an ID.
No retry is queued and later provisioning does not automatically replay or backfill
skipped changes. Once provisioned, an identical POST or equal-set PATCH reconciles a
saved direct grant, subject to the normal grant checks. If an earlier workspace binding
was removed, reductions and revokes cannot remove memberships from that old workspace;
those memberships require manual reconciliation.
Org/group bindings do not block direct-user synchronization:
state-layer authorization remains the additive union of applicable org, group and user grants.
Org/group mutations remain local state operations (with the same exact-role
validation for LLMO) and are **not propagated to Semrush**. Semrush synchronization
projects the direct user's saved role, not the effective capability union.
The recipient's JWT-wide FACS grants are not available
here; the caller's JWT is never substituted for them.

After grant/upgrade preflight, capabilities persist first and remain authoritative.
Strict capability-subset PATCH reductions and DELETE always persist locally before
Semrush preflight, and do not require IMS recipient membership to remove local access.
Equal PATCH sets use grant-path reconciliation, repeating membership and workspace
checks so an identical retry can recover a failed grant or upgrade. Only a request
that strictly reduces the currently stored capabilities uses cleanup-only reconciliation;
an identical retry after a persisted reduction follows the grant path.
Cleanup ignores inherited grants and accepts a deleted brand's existing own workspace.
Unresolved brands, unsafe workspace bindings and unresolvable recipients return `409` with the saved
mapping ID and manual-reconciliation guidance, not an endlessly retryable `502`.
Missing client configuration returns `503`. None of these errors restore local permissions. Correct the missing
configuration/workspace/recipient information and retry, or manually reconcile
Semrush membership when the recipient can no longer be resolved.
Transient lookup or upstream failures after the change is saved are retried
asynchronously (LLMO-9009): the API queues a `brand-role-sync` message with the
mapping ID on `FULFILLMENT_EVENTS_QUEUE_URL` and returns its normal success
response. This covers grants, upgrades, strict reductions and DELETE. The fulfillment
worker reads the user's current direct grant on the brand and re-applies it
(add/update, or remove when revoked). Retries of reductions and revokes are marked
`cleanup: true` and, like inline cleanup, only lower an existing member's role or
remove the member; they never add access or raise a role. The worker retries transient
failures up to its `SEMRUSH_SYNC_MAX_DELIVERIES` cap and logs anything it cannot sync
for manual reconciliation. Only transient failures are queued: a network error, a Semrush
transport failure, a Semrush workspace-call 401, or a Semrush or IMS 408/429/5xx. Every
other post-save failure keeps an explicit `502` with the mapping ID (never a rollback): any
other Semrush or IMS 4xx (including IMS 401 and Semrush token-endpoint failures), an
unreadable 2xx, an undeterminable direct membership, an unrecognized error, and a transient
failure whose retry cannot be queued.
When the shared Semrush client supplies a sanitized upstream message, the response
appends it to the saved-state guidance so the UI can display actionable failures
such as insufficient corporate-account user units. Raw response bodies, recipient
lists, OAuth failures, and transport diagnostics are not forwarded.
When a post-save failure still returns `502`, repeat the identical request to reconcile a
failed grant/upgrade; after a saved reduction, reconcile Semrush manually, or use DELETE if all access should be
removed. An identical reduction retry requires grant preflight and can be denied for
offboarded recipients or deleted brands. DELETE remains cleanup-only and can be
retried after failure. Preflight failures before the write are never queued. POST exact retries return
`200` without rewriting/notifying; another existing role still returns `409`.
PATCH can reconcile an identical stored role despite a stale `updatedAt`, without
a new write; a different role still returns `412`. DELETE retries reconcile even
when the stored set is already empty. An upstream DELETE `404` means already
absent. Both ABV adds and updates first look up the Semrush member's role:
lookup with a nonblank string in upstream `data.role` skips the membership write
when the trimmed role matches the requested role, including an effective Admin
role inherited from the parent workspace. A different role sends PATCH.
For a mismatched effective Admin role, synchronization first lists the
sub-workspace's direct members. It PATCHes when the recipient is listed;
otherwise it preserves inherited parent Admin access without a membership write.
Malformed or incomplete lists and lookup failures are surfaced as synchronization
errors, never interpreted as proof of inherited access. This check also applies
to reductions and reconciliation after a POST conflict; DELETE is unchanged.
The shared response wrapper means this is read as `response.data.data.role`.
An HTTP `200` with an absent, empty, whitespace-only or non-string role, or lookup
`404`, sends POST. Other lookup failures
stop synchronization without a membership mutation. A POST `409` allows one
additional role lookup, skipping PATCH when the role already matches and sending
PATCH only when a different nonblank role is present.
An absent role after the conflict, or lookup/PATCH failures, are surfaced,
not retried in a loop. A conflict alone is **not** synchronization.
Best-effort grant/change notifications
run after local persistence, before synchronization, so a failed sync does not lose
the email. Exact retries do not resend them.
Membership uses the recipient's current IMS email. If that email has changed,
prior Semrush identities require manual reconciliation; a DELETE `404` is logged
without exposing the email.

**Rollout considerations:** the shared
`@adobe-aem-sites/spacecat-shared-semrush-rbac-client@0.0.3` package is published
from the writable `Adobe-AEM-Sites/spacecat-shared` repository; the old
`adobe/spacecat-shared` repository is archived. The manifest and lockfile use
the published package, and a clean `npm ci` has been verified. The initial mapping
collapses Editor/Deployer to external editor; upstream editor's effective rights
are not verified. Validate that mapping and the configured gateway's v0 behavior
before deploying with the Semrush client configured. Full org/group propagation and recipient JWT/effective
access resolution are not implemented. State preflight and writes are not
serialized and there is no cross-system transaction, outbox or background repair;
concurrent grants/revokes can race and failed sync requires an explicit retry.
Do not treat this direct-grant prototype as a complete effective-access bridge.

Validation and authorization matrices belong in unit/PostgreSQL suites. No new
deployed e2e mutation is added: exercising unverified upstream role semantics
against real customer workspaces would be unsafe.

### Brand-user capability emails

Post-save email orchestration is implemented in `src/support/brand-user-notification.js`.
Authorization, pre-write membership verification, persistence, auditing, and notification
trigger decisions remain in the state-access-mappings controller.

`POST /state/access-mappings` sends a Post Office email after a fresh LLMO
user-to-brand binding is persisted (`201`). An active duplicate with capabilities
returns `409` unchanged; POST can refill an empty active row (`200`). Refills and
`PATCH /state/access-mappings/:id` send the same email after persistence (`200`),
but only when the saved capability set changed. Reordering, duplicates, or
omitting the automatically added View capability do not trigger another email
when the saved set is unchanged.
Both endpoints accept an optional `role` (`admin`, `deployer`, `editor`, or `viewer`).
The notification helper maps recognized values to `Brand Admin`, `Brand Deployer`,
`Brand Editor`, or `Brand Viewer` and passes the HTML-escaped display label as Post
Office `templateData.role_name` alongside the persisted capability flags. The template
renders this label without mapping role identifiers. The label is included only if the
saved capability set exactly matches the supplied role's preset, ignoring order and
duplicates:

| Role | Required saved capabilities (all prefixed with `llmo/`) |
| --- | --- |
| `admin` | `can_view`, `can_onboard`, `can_configure`, `can_deploy`, `can_manage_users` |
| `deployer` | `can_view`, `can_onboard`, `can_configure`, `can_deploy` |
| `editor` | `can_view`, `can_onboard`, `can_configure` |
| `viewer` | `can_view` |

Invalid, missing, or mismatched roles omit the template variable without blocking
capability writes or otherwise-triggered emails.
For LLMO, the capability request itself must still include View and exactly match
a supported role; role labels are notification metadata, not an authorization input.
The role is email-only metadata: it is not stored, does not determine permissions,
is not inferred from capabilities, and does not trigger email when only the role changes.
Admin provisioning does not send this notification.
This grants brand access, not IMS organization membership.

Configure `LLMO_UPDATE_BRAND_CAPABILITIES_EMAIL=llmo_modify_brand_user_capabilites` in the
deployment environment (Vault-backed secrets in hosted environments). The shared
email service also requires `ADOBE_POSTOFFICE_ENDPOINT`, `IMS_HOST`, and the
`LLMO_EMAIL_IMS_CLIENT_ID`, `LLMO_EMAIL_IMS_CLIENT_SECRET`,
`LLMO_EMAIL_IMS_CLIENT_CODE`, and `LLMO_EMAIL_IMS_SCOPE` settings.
The email service authenticates Post Office requests with `Authorization: Bearer <token>`
and `x-api-key: <LLMO_EMAIL_IMS_CLIENT_ID>`, including when an access token is supplied.
Recipient email and name come from IMS; brand and organization names come from the granting
tenant. The CTA points to `<LLMO_UI_BASE_URL>/org/<organizationId>/overview?brandId=<brandId>`.
`LLMO_UI_BASE_URL` defaults to `https://llmo.now`; set it in the deployment environment
to target a stage frontend. It must be an absolute HTTP(S) origin, optionally with a
trailing slash, without credentials, a path, query, or fragment. Invalid configuration
is logged and skips the notification without failing the saved grant.
Recipient names use IMS Admin `first_name` / `last_name`; missing names remain
empty. `actor_name` uses the authenticated manager's profile: `first_name` /
`last_name`, then `given_name` / `family_name`, then `name`. Actor names are
Unicode-normalized (NFKC), stripped of control/invisible/bidi characters, and
whitespace-normalized before HTML escaping. Missing names, names longer than
100 Unicode code points, and link-like names (URIs, domains, email addresses,
or IPv4 addresses) use `A brand manager` instead. This fallback is logged
without the profile name and does not block grants or notifications. Actor
names are never taken from the request body. These checks are defense-in-depth,
not a guarantee against every social-engineering phrase.

Before persisting a LLMO user-to-brand POST or PATCH upgrade, the service validates the
recipient's canonical IMS ID and requires the granting org to appear in
`getImsAdminOrganizations(recipientId)`, using the API service's IMS credentials.
No membership is inferred from the access mapping for grants/upgrades.
Unchanged sets require membership verification because remote access may need to
be added or increased during reconciliation. Only strict permission reductions
and DELETE skip membership verification. Invalid recipient IDs supplied to POST return `400`;
PATCH grants/upgrades return `409` before persistence when the stored recipient ID
is non-canonical. Cleanup reports `409` after saving local permissions instead.
Absent membership evidence or unsupported responses return `403`; failed
or timed-out membership lookups return `502`. Membership verification has its
own five-second deadline, including IMS service-token acquisition. These
failures are logged and prevent the write,
even when email configuration is absent. POST refills of empty rows use the same
pre-write check. Org-subject/ASO bindings and admin provisioning are unchanged.

Template data includes `recipient_name`, `actor_name`, `brand_name`,
`organization_name`, `brand_url`, and boolean `can_view`, `can_onboard`,
`can_configure`, `can_deploy`, `can_manage_users`. These reflect the persisted
capabilities, including automatically added View. Flags are derived from
`PRODUCTS_CAPABILITIES` for the mapping's product, dropping the product prefix.
New catalog capabilities therefore appear in the payload automatically; the
external Post Office template must also be updated to display them.
To describe the full intended
role in the email, the caller must include all selected capabilities in the
POST or PATCH request.

After persistence and the audit event, the service waits at most five seconds
total for the notification: organization, brand, and recipient-profile lookups,
plus email sending and its email-service token acquisition. This deadline is
independent of the pre-write membership deadline.
Missing email configuration, failed post-save lookups, failed delivery, or a notification
timeout are logged without failing the persisted grant. On timeout the endpoint
still returns `201` for a fresh POST or `200` for an empty-row refill or PATCH. In-flight
lookups or sends are not cancelled; lookups completing after the deadline do not
start an email send. An already-started send may finish later, but completion
after the response is not guaranteed in Lambda. There is no
automatic delivery retry; retrying POST for a non-empty active mapping returns
`409` without sending another email. No local HTML asset is loaded.

PATCH `updatedAt` is compared as an opaque timestamp string against the row read
by the handler; echo the GET value verbatim, including fractional seconds. This
read-time check rejects tokens already stale at that read, but is not atomic with
the subsequent write and does not serialize simultaneous writers. Atomic version
checks in the data-service RPC are outside this change.

### Preventing audit and import execution for selected sites

Set the boolean `config.skipAuditEnablement` through the existing authenticated
`PATCH /sites/{siteId}` endpoint:

```json
{
  "config": {
    "skipAuditEnablement": true
  }
}
```

This flag excludes the site from enablement and scheduling of **all audits and
imports**. It overrides existing site/org/default enablement when the jobs
dispatcher selects sites. Onboarding does not enable or trigger audits/imports,
and the audit worker also skips already queued audits. Unflagged sites are unchanged;
there is no tenant-name or IMS-org allowlist.

Stored metrics and audit history remain readable and are not deleted or hidden.
This flag does not change audit-status presentation. Set `skipAuditEnablement` to
`false` to restore normal scheduling;
previous enablement configuration is retained. Non-boolean values are rejected.

The shared flag/accessor are `skipAuditEnablement` / `getSkipAuditEnablement()`,
replacing `isDemo` / `getIsDemo()`. Existing stored values are not automatically
migrated; explicitly set the new flag for the intended sites.
Rollout requires publishing the shared-data-access enablement guards first, then
updating the API service, audit worker, and jobs dispatcher to that published
version and deploying their guards. No Mystique metrics or audit-status changes
are needed.
Do not set production flags before this rollout is complete. An import already
queued before rollout is not cancelled.

The reference demo site is `34bb79c0-c901-4241-929e-a9c930560e03`
(`aemrefdemoshared`). Configure it only after rollout, verify the flag with
`GET /sites/{siteId}`, confirm no audits/imports are scheduled, and verify SHM can
still display its available historical scores.
This code change does not modify that production site.

## Development

### CI

The shared CI workflow validates Conventional Commit PR titles and retains the
build, integration, coverage, bundle and semantic-release checks. Title edits use
a lightweight GitHub-owned validator with read-only PR permissions, without
rerunning the heavy build. Legacy release-preview comments are no longer posted;
retiring that comment-only workflow does not remove the release checks.

### Unit tests

Read the [testing and mocking guide](docs/testing.md) before adding or changing
unit tests. Its [executable example](test/examples/mocking-lifecycle.test.js)
shows suite-level module reuse with fresh per-test fakes and controller instances.
Existing tests may contain legacy exceptions; they are not the default template.

`npm test` runs the unit tests with coverage in parallel using at most four Mocha
workers. The worker limit bounds concurrent memory use alongside the 3072 MiB
per-process heap ceiling on the four-core CI runner. PostgreSQL integration tests
and tests matching `Post-Deploy` are excluded. In parallel mode, the root
`afterAll` hook flushes V8 coverage after each test file, before Mocha shuts down
its worker pool. In serial mode, it runs once after the suite. The parallel
parent exits naturally rather than forcing the process to exit.

For a serial coverage run with an 8192 MiB heap, use
`npm run test:serial -- --forbid-only` so exclusive tests cannot silently filter
the suite.

To run selected unit-test files without the full-suite coverage gate, use
`npm run test:files -- test/path/to/first.test.js test/path/to/second.test.js`.
Both scripts retain the unit-test network guard, 10-second timeout, and
integration/Post-Deploy exclusions. Always supply explicit files to `test:files`;
do not override its grep/invert flags. See the [runner and debugging recipes](docs/testing.md#running-and-debugging-tests)
for guarded serial and inspector use.

For a worker out-of-memory failure, isolate the affected file with `test:files`
and reduce its retained fixtures or split the file if it exceeds the per-worker
heap. Reducing the worker count lowers concurrent memory use but does not raise
an individual worker's heap limit. Treat worker count and heap ceiling as a pair
when tuning, and measure memory and runtime on the existing CI runner.

### Prerequisites

- **Node.js** (see `.nvmrc` for version)
- **Docker Desktop** (or equivalent Docker daemon)
- **AWS CLI** + ECR access for the private `mysticat-data-service` image

### Option 1: Local PostgreSQL via Docker (Recommended)

The API service uses PostgreSQL + PostgREST as its data backend. The same Docker Compose stack used by integration tests can be used for local development.

#### 1. Authenticate Docker to ECR (first time / every 12 hours)

The data-service image is hosted in a private AWS ECR registry under **SpaceCat Development (AWS3338)**.

1. Get temporary AWS credentials from KLAM for the **SpaceCat Development (AWS3338)** account
2. Add them to `~/.aws/credentials` under a profile name of your choice (e.g. `spacecat-dev`):

```ini
[spacecat-dev]
aws_access_key_id = <your-access-key-id>
aws_secret_access_key = <your-secret-access-key>
aws_session_token = <your-session-token>
```

3. Authenticate Docker to ECR (replace `spacecat-dev` with your profile name):

```bash
aws ecr get-login-password --profile spacecat-dev --region us-east-1 \
  | docker login --username AWS --password-stdin 682033462621.dkr.ecr.us-east-1.amazonaws.com
```

ECR login tokens expire after 12 hours. Re-run step 3 if you see `pull access denied` errors.

#### 2. Start the database stack

```bash
docker compose -f test/it/postgres/docker-compose.yml up -d
```

This starts:
- **PostgreSQL 16** on port `55432`
- **PostgREST** (with auto-applied dbmate migrations) on port `3300`

Wait for PostgREST to become ready:

```bash
curl -sf http://localhost:3300/ > /dev/null && echo "Ready" || echo "Not ready yet"
```

#### 3. Create your `.env` file

```bash
cp .env.example .env
```

All required variables (including `POSTGREST_API_KEY`) are pre-filled with working local-dev values. See [`.env.example`](.env.example) for details. The canonical source of truth for env variables is `test/it/env.js`.

#### 4. Start the development server

```bash
npm start
```

The server will start on `http://localhost:3002` by default.

#### 5. Tear down the database stack

```bash
docker compose -f test/it/postgres/docker-compose.yml down -v
```

### Option 2: Connect to Dev PostgREST Directly (No Docker)

If you don't want to run Docker locally, you can point the API service directly at the dev environment's PostgREST instance via CloudFront. This requires VPN access from a supported Adobe office (Basel, Dublin, San Jose).

> **Limitations**: The anonymous PostgREST role only supports **SELECT** and **INSERT**. UPDATE and DELETE operations require a `POSTGREST_API_KEY` JWT signed with the dev environment's secret (stored in Vault).
>
> Binding-sensitive brand writes additionally require a verified writer-consistent
> endpoint. The direct CloudFront option below has no verified writer-read topology
> in this API and is rejected with a typed 503 for those writes; other read-only
> development remains available. Use the local Docker PostgREST option for binding
> development until the contract owner confirms a supported direct-dev writer route.
> Production accepts only the supported internal writer topology, never loopback.

1. Copy the `.env.example` and update the PostgREST URL to the dev CloudFront URL:

```bash
cp .env.example .env
```

```plaintext
POSTGREST_URL=<dev CloudFront URL>
```

Find the dev CloudFront URL in the [mysticat-data-service CLAUDE.md](https://github.com/adobe/mysticat-data-service/blob/main/CLAUDE.md) under "CloudFront URLs" (not listed here as this is a public repo).

2. Start the dev server:

```bash
npm start
```

### Option 3: Full mysticat-data-service Stack

For a richer local environment (Swagger UI, separate test database, persistent data), clone the [mysticat-data-service](https://git.corp.adobe.com/anthropic/mysticat-data-service) repo and use its Docker Compose setup:

```bash
cd /path/to/mysticat-data-service/docker
docker compose up -d
```

This starts:
- **PostgreSQL 16** on port `5432` (with persistent volume and auto-applied migrations)
- **PostgREST** on port `3000`
- **Swagger UI** on port `8080` (API exploration at http://localhost:8080)

Then use the same `.env` from Option 1 (`cp .env.example .env`), but change the PostgREST URL:

```plaintext
POSTGREST_URL=http://localhost:3000
```

### Changing the Port

The dev server defaults to port `3002`. To change it, set the `PORT` variable in your `.env` file:

```plaintext
PORT=3001
```

### Build

```bash
$ npm install
```

### Test

```bash
$ npm test
```

### Offsite recommendation output

The Slack `run audit` command accepts `output:v2` (the default, actionable briefs)
or `output:v1` (strategic recommendations) for cited, Reddit, YouTube, LinkedIn and
`offsite-brand-presence`, including CSV runs. Scheduled runs get the same default
from the audit worker once
[spacecat-audit-worker PR 161](https://github.com/Adobe-AEM-Sites/spacecat-audit-worker/pull/161)
is deployed; until then they stay on v1. In v2, `maxRecommendations` (1-10, default 5)
and `maxBriefsPerRecommendation` (1-8, default 8) are ceilings. With `output` omitted,
malformed v2 controls are rejected; add `output:v1` to keep the strategic output.
An omitted `playbooks` considers all supported evidence-eligible work; an explicit
comma-separated list narrows it, for example `playbooks:produce-text,produce-video`.
V1 ignores quantity/playbook controls. Send `help` to Spacecat in Slack and read
the **Run Audit** entry for all supported labels and complete command syntax.
Wikipedia brief output is not supported.

With an explicit locale, full suggestion responses resolve known v2 recommendation,
impact and brief text from each node's locale map, with English fallback; those
recognized maps are omitted from the localized view. Without a locale, nested impact
and brief maps pass through unchanged. Root `data.i18n` is still omitted in both cases;
other opaque nested maps are not interpreted. Neither response is a canonical edit
payload. PATCH retains its existing whole-object replacement semantics.
Worker propagation and UI support are separate integration requirements; API
queue admission alone does not prove end-to-end brief generation or rendering.

### E2E Tests

End-to-end tests validate the API against the live CI environment.

#### Setup

Add the following to your `.env` file:

```plaintext
USER_API_KEY=your_api_key_for_ci_environment
```

The E2E tests use a hardcoded test site ID and auto-discover opportunities/suggestions for testing.
(You can change site id according to you)

#### Run E2E Tests Locally

```bash
$ npm run test-e2e
```

### Lint

```bash
$ npm run lint
```

### Integration Tests

Integration tests exercise routing, controllers, DTOs, access control, and data
access against a real PostgreSQL/PostgREST backend. External vendors may be
replaced by local stateful mock services or targeted transport stubs. The
[IT guide](test/it/README.md) defines the harness, fixture ownership, and reset
boundaries; the [testing guide](docs/testing.md#integration-and-deployed-tests)
explains how these differ from unit and deployed tests.

```bash
# PostgreSQL suite (requires Docker + ECR access)
$ npx mocha --require test/it/postgres/harness.js --timeout 30000 'test/it/postgres/**/*.test.js'
```

The PostgreSQL suite runs automatically in CI as a GitHub Actions job. For the full guide on structure, extending tests, and troubleshooting, see [test/it/README.md](test/it/README.md).

### Prompt-Suggestion Schedule Provisioning

The [active-brand provisioning spec](docs/specs/2026-10-08-active-brand-prompt-suggestion-schedules.md)
defines API eligibility, provisioning callers, execution intent, retry behavior
and validation gates. It supersedes the historical onboarding schedule spec.

## Required ENV Variables

Currently, audit worker requires two env variables:

```plaintext
AUDIT_JOBS_QUEUE_URL=url of the queue to send audit jobs to
AUDIT_REPORT_SLACK_CHANNEL_ID=slack channel id to send the audit reports to
RUM_DOMAIN_KEY=global domain key for the rum api
SLACK_BOT_TOKEN=slack bot's token,
```

Impact highlights (`GET /sites/:siteId/llmo/impact-highlights`) requires:

```plaintext
DRS_RESULTS_BUCKET=DRS results bucket holding impact-highlights/v1/ artifacts (e.g. drs-v2-prod-results)
```

The Lambda role needs read access to that bucket's `impact-highlights/v1/` prefix only.

Product feedback (Brand Claims, Overview, and general "Send feedback") requires:

```plaintext
ABV_LEARNING_DATA_BUCKET=shared ABV learning-data S3 bucket
ABV_ID_HASH_SALT=shared HMAC salt used to derive stable pseudonymous ABV user ids (kept for continuity; records also carry the identifiable submitter)
```

Report-level records are stored under `product_feedback/brand_claims/{rating}/{tier}/...`.
Claim-cluster records use the separate
`product_feedback/brand_claims/claim_cluster/{rating}/{tier}/...` prefix and include a
snapshot of the visible cluster identifier and claim text.

The general "Send feedback" endpoint (`POST /v2/orgs/:spaceCatId/brands/:brandId/product-feedback`) uses the
same two variables. Its records are stored under
`product_feedback/general/pages/{page}/{tier}/...`, and an optional screenshot under
`product_feedback/general/screenshots/{page}/{eventId}.{png|jpg}`.

Fulfillment worker requires the following env variable:

```plaintext
FULFILLMENT_EVENTS_QUEUE_URL=url of the queue to send fulfillment events to
```

Organizations controller requires the following env variable:

```plaintext
SLACK_URL_WORKSPACE_EXTERNAL=url of the external Slack workspace, used to generate the Slack channel url
```

Slack controller requires the following env variables:

```plaintext
IMS_CLIENT_ID=client id for the IMS API
IMS_HOST=host for the IMS API
IMS_CLIENT_CODE=client code for the IMS API
IMS_CLIENT_SECRET=client secret for the IMS API

SLACK_TOKEN_WORKSPACE_EXTERNAL_ELEVATED=Slack token for the external workspace, elevated permissions
SLACK_OPS_CHANNEL_WORKSPACE_EXTERNAL=channel ID to use for operations messages in the external workspace
AGENT_WORKFLOW_STATE_MACHINE_ARN=ARN of the generic agent Step Functions workflow (used by the brand-profile Slack command)
```

LLMO onboarding requires the following env variable:

```plaintext
SLACK_LLMO_ALERTS_CHANNEL_ID=slack channel id for LLMO onboarding alerts (data folder exists, site already assigned)
```

Brand Claims sync Slack command (`sync-brand-claims [apply]`, LLMO-8351):

```plaintext
BRAND_CLAIMS_SYNC_EXCLUDED_ORG_IDS=comma- or space-separated organization IDs (internal or test orgs) that the sync skips.
  Optional. When unset, no organization is excluded.
```

LLMO onboarding completion link (Slack -> elmo-ui hand-off, LLMO-7369):

```plaintext
LLMO_UI_BASE_URL=base URL of the standalone elmo-ui (serenity-ui) app.
  Required for a clickable direct brand link in Slack; no production fallback.
  If unset, Slack omits the link and logs a warning.
```

Approving a Slack-created pending Serenity brand opens the completion wizard in
elmo-ui. The operator selects markets/languages and prompt generation; authenticated
activation with `completeOnboarding: true` provisions the sub-workspace and projects.
Other pending-brand approvals retain their existing sub-workspace-only behavior.

Sandbox audit rate-limit (optional):

Minimum hours that must elapse before the same audit can run again for the same site. 
Default is 4 hrs. Set the variable to 0 to disable the rate-limit
entirely.

```plaintext
SANDBOX_AUDIT_RATE_LIMIT_HOURS=4
```

Import controller requires the following env variables:

```plaintext
IMPORT_CONFIGURATION=JSON document which includes the following configuration properties:
  - allowedApiKeys: array of allowed API keys, used to authenticate import requests
  - queues: array of queue names to use for import jobs. If a queue name is removed from this array, it will no longer be available for new import jobs
  - queueUrlPrefix: prefix for import queue URLs (eg. https://sqs.us-east-1.amazonaws.com/1234567890/), used to create the complete queue URL for import jobs
  - s3Bucket: the S3 bucket to store import job artifacts
```

The `multipartFormData` wrapper uses the following optional env variables:

```plaintext
MULTIPART_FORM_FILE_COUNT_LIMIT=Maximum number of files which can be included in a multipart/form-data request (defaults to 5)
MULTIPART_FORM_MAX_FILE_SIZE_MB=Maximum file size in MB for a single file in a multipart/form-data request (defaults to 20)
```

The lean opportunity view (`GET /sites/:siteId/opportunity-views/:opportunityId`) needs no env
variables: it has no paging cursors to sign and no per-family rollout flags. See
[docs/opportunity-view/](docs/opportunity-view/) for its contract.

## Operations & Runbooks

- [Release-caused outage (diagnose → verify → revert)](docs/runbooks/release-caused-outage.md) — what to do when the API starts failing broadly after a deploy, including how to confirm a release is the cause before reverting and the `main is not a function` bundle-failure signature.

## Conversation CTAs and consented staff follow-up

`src/support/conversation-cta-catalog.js` is the static, typed registry. The first
entry, `prompt_strategy_help`, offers fixed copy on registered prompt-strategy
intent triggers. Evaluation creates or reuses a caller-owned offer, never a request
or staff notification. Page IDs filter definitions; they never grant access.

The customer surface is `POST /organizations/:organizationId/conversation-ctas/evaluate`,
`GET /organizations/:organizationId/conversation-ctas/:offerId`,
`POST /organizations/:organizationId/conversation-ctas/:offerId/events`, and
`POST /organizations/:organizationId/service-requests`. Every operation requires a
human IMS/JWT identity, organization access and current live brand/site scope.
API keys and S2S principals are denied. UUID spelling is canonicalized before
org-bound actor hashing. Historical consent is never transferred when a brand moves.
Enabled customer operations use the existing writer-consistent PostgREST client
for eligibility, offer identity, engagement and request replay. Balanced reader
replica lag must not turn a newly created offer into a 404 or a committed retry
into a conflict. The normal supported writer-routing configuration is required;
unsupported destinations fail closed.

Only explicit submission of the current form, copy and consent versions stores
contact details. The required `consent.locale` records the locale of the displayed
versioned consent copy; no language or legal approval is inferred. Invalid fields
return `400 INVALID_REQUEST` with a bounded `field` identifier so the form can keep
its editable draft. The email validator enforces the database's no-whitespace,
dotted-domain boundary before insertion. Identical replay returns the same PII-free
receipt; changed payloads (including locale) and a second open request conflict.
Names and briefs containing NUL (`U+0000`) are rejected before insertion with a
field-specific `400 INVALID_REQUEST`, not reported as storage unavailability.
Evaluation `sessionId`, `turnId` and `pageId` also reject NUL with `400
INVALID_EVALUATION` before offer access, including while the feature is disabled.
Form opening, canceling, impressions, model utterances and MCP evaluation cannot
request contact. First-party actions are fixed relative paths and need no UI origin;
MCP-source offers use the approved absolute HTTPS origin. The SPA executes only its
registered route map, never returned arbitrary URLs.

Feature-off evaluation returns an authorized `200` with an empty list without offer
storage. Disabled customer reads/submissions return non-retryable `403` codes.
Staff offers require the org flag, request submission enabled, a valid private Slack
destination and no `NEW`/`CONTACTED` request for the actor/service/brand across sessions.
Reused offers echo this evaluation's trigger/source while stored attribution stays
immutable. A new explicit staff ask may revive a dismissed unaccepted offer; submitting
the still-dismissed offer returns `410 CTA_RETIRED` without storing contact or notifying
staff. Accepted requests remain one-per-offer even after `CLOSED`; version changes retire
old offers instead of changing their consent, and a new conversation is needed for a new offer.

`GET /service-requests?status=NEW&organizationId=<uuid>&unnotified=true`
is the private recovery queue (100 rows per page, ascending `created_at` then `id`).
Continue with the opaque `pagination.cursor` and unchanged filters while
`pagination.hasMore` is true; the final cursor is null. Offset is not supported.
Keyset paging preserves remaining results when staff transitions earlier-page requests
out of the selected status. `GET /service-requests/:requestId`
looks up the id carried by a staff notification; `PATCH /service-requests/:requestId`
accepts `NEW`, `CONTACTED` or `CLOSED`. All are internal routes requiring an authenticated
IMS/JWT human plus `hasAdminAccess()`, not API-key or service access. Staff reads and
updates log a stable salted acting-user hash, never contact data or credentials.
An omitted queue `status` lists all statuses; when supplied it must be `NEW`,
`CONTACTED` or `CLOSED`. An empty `status=` is invalid, not an unfiltered query.
Only these staff read surfaces disclose contact details. The winning request insert
sends only request id and verified org/brand context through the internal Slack workspace.
Failure leaves the request committed and `notified_at` null; safe failure categories,
SQLSTATE/PostgREST codes and constraint identifiers are logged without row details.
Customer replay never resends. An unnotified filter is not an implemented retry job
or alert: accountable queue ownership, recovery/escalation and an approved backlog
alert or sweeper are required before enabling. No staff dashboard is claimed.

Deploy the data-service migration and disabled API first, then UI, MCP and agent.
`CONVERSATION_CTAS_ENABLED` and `SERVICE_REQUESTS_ENABLED` default false. The entry
also requires the org-level LLMO flag `prompt_strategy_staff_follow_up_enabled`.
Keep these and the agent's `ABV_CONVERSATION_CTAS_ENABLED` off until the nominated
non-production org proves evaluation, explicit current consent, one durable request
and one private notification (or intercepted notification plus protected queue).
Prerequisites: approved HTTPS-only `ABV_CTA_UI_ORIGIN` for MCP links, approved private
`SERVICE_REQUEST_SLACK_CHANNEL_ID`, accountable staff queue/recovery owner, stable
`ABV_ID_HASH_SALT`, verified `AZURE_OPENAI_CTA_DEPLOYMENT` and privacy/retention approval.
Retention/erasure periods, abandoned-offer expiry/cap and cleanup ownership are not
approved or implemented here; uniqueness and the gateway's egress bucket are not total
row caps. These are explicit before-enable holds, not implicit approval to retain data
forever. See Data PR #181's schema retention section. There are no fallback destinations
or seeded eligibility grants. Configure the same approved MCP origin in consumers;
never roll back the migration after accepting real requests.

Focused checks: `npm run test:files -- test/controllers/conversation-ctas.test.js`
and the real-PostgREST `test/it/postgres/conversation-ctas.test.js`. The latter can
use an owned migrated local test stack with `IT_POSTGREST_PORT` and the standard
local writer JWT; never target a deployed endpoint. See the OpenAPI contract in
`docs/openapi/conversation-ctas-api.yaml` for error codes and wire shapes.
