# Brands API

CRUD management for brands within an organization. Brands group one or more sites under a named entity and carry metadata used across LLMO features (brand presence, opportunities, market tracking). Data is stored in normalized Postgres tables via PostgREST.

---

## API Paths

| Method | Path | Description |
|--------|------|-------------|
| GET | `/v2/orgs/:spaceCatId/brands` | List all brands for an org |
| GET | `/v2/orgs/:spaceCatId/brands/:brandId` | Get a single brand by ID |
| POST | `/v2/orgs/:spaceCatId/brands` | Create a new brand |
| PATCH | `/v2/orgs/:spaceCatId/brands/:brandId` | Update a brand (partial) |
| PATCH | `/v2/orgs/:spaceCatId/brands/:brandId/brand-context` | Edit the brand-profile fields (`keyProducts`, `brandVoiceAttributes`, `certifications`, `supportChannels`, `brandTagline`, `missionStatement`, `sustainabilityPosture`, and `buyerPersonas` per persona) |
| GET | `/v2/orgs/:spaceCatId/brands/:brandId/brand-context/text` | Read the approved Brand Context text (with its `source`) and the latest AI suggestion |
| PUT | `/v2/orgs/:spaceCatId/brands/:brandId/brand-context/text` | Save the approved Brand Context text; optional `source` (`customer` or `ai_generated`) |
| PUT | `/v2/orgs/:spaceCatId/brands/:brandId/prompt-preferences` | Replace the brand's job-owned `promptPreferences` (admin or S2S `brand:write`) |
| POST | `/v2/orgs/:spaceCatId/brands/:brandId/brand-context-prefill` | Write a generated `brandContext` while it is blank or a `pending` draft (admin or S2S `brand:write`) |
| DELETE | `/v2/orgs/:spaceCatId/brands/:brandId` | Soft-delete a brand |
| GET | `/v2/orgs/:spaceCatId/brands/:brandId/prompts` | List prompts for a brand |
| POST | `/v2/orgs/:spaceCatId/brands/:brandId/prompts` | Create prompts for a brand |
| GET | `/v2/orgs/:spaceCatId/brands/:brandId/prompts/:promptId` | Get a single prompt |
| PATCH | `/v2/orgs/:spaceCatId/brands/:brandId/prompts/:promptId` | Update a prompt |
| DELETE | `/v2/orgs/:spaceCatId/brands/:brandId/prompts/:promptId` | Delete a prompt |
| POST | `/v2/orgs/:spaceCatId/brands/:brandId/prompts/delete` | Bulk-delete prompts |

**Path parameters:**
- `spaceCatId` — Organization UUID
- `brandId` — Brand UUID (or brand name for PATCH/DELETE — resolved via case-insensitive name lookup if not a UUID)
- `promptId` — Prompt UUID

---

## Manual offsite audit targeting (LLMO-8403)

The manual Slack brand-presence path validates an active same-organization brand
and product-visible site membership. Only matching unique active primaries can
dispatch; shared or linked targets remain blocked pending deployed-consumer proof.
This does not enable sharing or protect other dispatch paths.

See the [LLMO-8403 manual targeting runbook](../runbooks/llmo-8403-manual-brand-targeting.md)
for command syntax, error/log contracts, API reuse, ownership and cutover/backout gates.

## Brand Data Model

All brand endpoints return and accept the same shape:

```json
{
  "id": "019cb903-1184-742b-9a16-bc7a8696962f",
  "name": "Adobe",
  "baseSiteId": "c2473d89-e997-458d-a86d-b4096649c12b",
  "baseUrl": "https://adobe.com",
  "status": "active",
  "origin": "human",
  "description": "Adobe Inc.",
  "vertical": "Software & Technology",
  "promptPreferences": {},
  "region": ["US", "GB", "DE"],
  "urls": [
    { "value": "https://adobe.com", "onboarded": true, "siteId": "c2473d89-e997-458d-a86d-b4096649c12b" },
    { "value": "https://adobe.com/products", "onboarded": true, "siteId": "c2473d89-e997-458d-a86d-b4096649c12b" },
    { "value": "https://yahoo.com", "onboarded": false }
  ],
  "socialAccounts": [
    { "url": "https://twitter.com/adobe", "regions": ["US"] }
  ],
  "earnedContent": [
    { "name": "TechCrunch", "url": "https://techcrunch.com", "regions": ["US"] }
  ],
  "brandAliases": [
    { "name": "Adobe Inc", "regions": ["US"] },
    { "name": "ADBE", "regions": [] }
  ],
  "competitors": [
    { "name": "Microsoft", "url": "https://microsoft.com", "regions": [] },
    { "name": "Canva", "url": "https://canva.com", "regions": ["US"] }
  ],
  "siteIds": ["c2473d89-e997-458d-a86d-b4096649c12b"],
  "updatedAt": "2026-01-02T00:00:00Z",
  "updatedBy": "user@adobe.com"
}
```

**Field notes:**
- `baseSiteId` — UUID of the brand's primary site in the same organization. Optional on create; an upsert preserves an existing anchor, while an explicit PATCH can re-point it. Brands created without an anchor are forced to `pending`. Qualified siblings may share a primary through the transactional admission contract below; index removal alone is not authorization.
- `baseUrl` — read-only, resolved from `baseSiteId` (the site's `base_url`). Not accepted on write.
- `status` — `active` (default), `pending`, or `deleted`; use `pending` for brands awaiting review. Forced to `pending` if `baseSiteId` is not provided on create.
- `origin` — `human` (default) or `ai`
- `region` — ISO 3166-1 alpha-2 country codes. Supplied and stored scopes are preserved regardless of Semrush binding, status or rollout; market-agnostic callers explicitly supply `[]`.
- `urls` — brand URLs, optionally with paths (e.g. `https://adobe.com/products`). Every submitted URL is persisted to `brand_urls` regardless of whether its base resolves to a registered site. Each response entry carries:
  - `value` — the submitted URL, normalized via `composeBaseURL`.
  - `onboarded` — **response-only, ignored on input.** `true` when the URL's base matches a `sites` row in the organization (those URLs also populate `brand_sites` and feed CDN / Search Console config). `false` for external-only URLs. Legacy brands created before LLMO-4435 have no `brand_urls` rows; in that case the response falls back to expanding `brand_sites` and all entries are implicitly `onboarded: true`.
  - `siteId` — **response-only, ignored on input.** UUID of the matching site when `onboarded: true`; absent / `null` otherwise.
  - Multiple paths under the same base URL share one `brand_sites` row.
- `socialAccounts` — `url` and `regions` are persisted and returned; `platform` sent by the UI is discarded
- `earnedContent` — `name`, `url`, and `regions` are persisted and returned
- `brandAliases` — each entry includes `name` and `regions`; accepts plain strings or `{ name }` objects on write
- `competitors` — each new name requires a valid absolute HTTP(S) `url`. Plain strings and `{ name }` objects may omit the URL only for an exact existing name with a valid stored URL; omission preserves it. Explicit null, blank or invalid URLs are rejected before mutations. Reads may still expose historical nullable URLs. Each entry includes `name`, `url`, and `regions`; omitted aliases are preserved and explicit `aliases: []` clears them. Pending or ignored discoveries retain their identity and review lifecycle; approval requires a valid stored URL, while rejection remains available without one.
- `siteIds` — read-only, resolved from `urls` via the `brand_sites` join table
- `keyProducts`, `brandVoiceAttributes`, `certifications`, `supportChannels` (lists), `brandTagline`, `missionStatement`, `sustainabilityPosture` (text) and `buyerPersonas` (a list of `{ name, description, primaryProductLines, topicPriorities }`) — brand-profile fields from the brand's Brand Context record, each returned as `{ value, source }`. Only `GET` brand and `GET` list return them, and only for callers with LLMO access (`x-product: LLMO`, admin or S2S); otherwise they are omitted. Write responses (POST, PATCH, status) omit them. `source` is `customer`, `discovered` (web search) or `ai_generated`. Empty values, or a brand with no active Brand Context record, give `[]` / `null` with `source: null`; a filled value whose label is missing or unrecognized keeps its value with `source: null`. `discovered` and `ai_generated` values come from third-party web content: render them as text and treat them as untrusted in LLM prompts. Ignored on POST/PATCH; edit them with `PATCH /v2/orgs/:spaceCatId/brands/:brandId/brand-context` (below).
- `promptPreferences` — **job/admin-only** object of mined prompt-generation preferences (structure / phrasing / topic / branding / products / prompt_examples), written wholesale by the prompt-preference mining job over S2S and consumed by prompt generation. Defaults to `{}`. Read-only on POST/PATCH (silently stripped, for every caller); set it with `PUT /v2/orgs/:spaceCatId/brands/:brandId/prompt-preferences`.
- `brandContext` — **Deprecated:** use `GET`/`PUT /v2/orgs/:spaceCatId/brands/:brandId/brand-context/text`. Customer-editable claims-extraction context (≤ 4000 characters; blank is stored as `null`). While it is blank or still a `pending` draft, mystique may write a generated draft through `POST /v2/orgs/:spaceCatId/brands/:brandId/brand-context-prefill`; a customer who clears the draft does not get it back (the `brands.brand_context_prefilled_at` marker). Such a write has `updatedBy: "brand-context-prefill"` and `brandContextStatus: "pending"`.
- `brandContextStatus` — **Deprecated:** use `GET`/`PUT /v2/orgs/:spaceCatId/brands/:brandId/brand-context/text`. `pending` while `brandContext` is an unreviewed generated draft, `active` once the customer owns it (default). Only the prefill route sets `pending`. A POST/PATCH that changes or clears `brandContext` sets `active`, whatever status it sends. Text is compared after trimming, so a whitespace-only edit is not a change. Send `active` to accept an unchanged draft; omitting it or echoing `pending` leaves it unchanged; any other value is `400`.

**Configuration regions:** supplied brand `region` and alias, competitor,
social, earned and associated-brand `regions` retain their supplied and stored
scopes regardless of Semrush binding, status or rollout. Market-agnostic callers
explicitly supply empty arrays. Every applicable configuration entry participates
in every Semrush project, subject to URL, identity and vendor constraints.
Omitted or null child collections are preserved, including discovered/rejected rows.
Specialized alias and competitor reads preserve the child rows' regions without
requiring a parent binding join.
For `PATCH /v2/orgs/{spaceCatId}/brands/{brandId}/socials/status`,
`PATCH /v2/orgs/{spaceCatId}/brands/{brandId}/competitors/status`, and
`PATCH /v2/orgs/{spaceCatId}/brands/{brandId}/associated-brands/status`, candidate
review writes change only review status and updater identity, preserving regions
without a reconciliation write.
Project geography, activation gates and prompt regions remain unchanged. The
prompt-region removal guard applies to every nonempty parent-region PATCH,
regardless of binding. Unbound empty-array edits also retain that guard. Bound
brands may explicitly clear parent configuration with `region: []` for
market-agnostic saves without changing prompt or project geography. Omitting
`region` does not run the guard. The bound clearing exception requires a literal
empty array; null or arrays containing blank strings are not explicit clearing.
This PATCH-only check does not constrain POST upserts or by-name writes.
Normal edits propagate bound configuration across eligible markets without
historical configuration-region filters; historical backfill and fleet resync
remain separate work under LLMO-8329.
Slack-onboarded drafts remain pending during Brandalf enrichment. Ordinary pending
approval, Slack onboarding completion and market provisioning persist the
Semrush binding through the same writer adapter without overwriting parent regions.
Activation succeeds only after the status and primary-site write returns a persisted
brand. A missing write result follows the incomplete-activation path with per-market
results preserved: Slack drafts remain pending with HTTP 502, and already-active
brands retain their status with HTTP 207.
Activation routes `409 brand_stale_write` through the same incomplete path; a retry
re-reads state server-side before the guarded write. Permanent name and site-ownership conflicts return HTTP 409
with `error: brand_duplicate_active_name` or `error: brand_site_org_mismatch` and
corrective messages. Both the legacy `brand_base_site_conflict` and current
`siteUrlTaken` storage codes produce `409 serenityActivationSiteConflict`,
requiring a different primary URL. Shared-binding policy rejections return
HTTP 409 with `error: shared_sites_not_enabled` or `error: shared_site_not_eligible`
and the policy's corrective message. These
terminal conflicts preserve the brand's status and per-market results; an
already-active brand is not reported as pending.
Binding-sensitive parent writes use the common transactional admission/writer
seam, including scoped workspace-pointer persistence. There is no model-save
fallback or opposite-binding retry. The writer fences the exact candidate UUID
and observed `updatedAt`; a concurrent identity/version change returns
`409 brand_stale_write`. Fresh identities are create-only, so a same-name winner
cannot be silently overwritten (`409 brand_name_conflict`). Only unprovisioned
creates may restore a visible deleted identity through exact-version upsert;
restoration does not admit it into an occupied shared site. Parent and child
collection writes remain independent transactions.
A prepared workspace is never automatically emptied or deleted: another request
may already have adopted it. Late create failure reports `provisioningPending`
and scoped `recovery`, not complete rollback.
Primary-key and workspace-pointer unique violations are not classified as name
conflicts.
Create/by-name upsert URL responses combine committed customer rows with untouched
discoveries and market links from the writer snapshot, without a post-sync replica
read. Discoveries committed after that snapshot are not guaranteed to appear in the
save response; subsequent reads reflect them once the reader has caught up.
PATCH can reload untouched collections from the reader, but writer-returned parent
fields and explicitly synchronized collections take precedence over that read.
Status and name edits additionally fence the writer's status and name against the
snapshot used by their guards. Changed guard state returns
`409 brand_stale_write`; missing state without a concurrency token retains the
not-found response and never authorizes the edit. A generic PATCH whose guard
snapshot reports an active brand cannot set it to pending and returns
`409 brand_status_demotion_not_allowed`. A status/name change after the pre-read
instead misses the writer fence and returns `409 brand_stale_write`. Intentional
demotion uses the dedicated status endpoint; reads expose the demoted state once
the reader reflects that status write.

Fresh Semrush provisioning inserts its pre-generated identity without replacing a
same-name winner. A conflicting identity returns `409 brand_name_conflict` before
child writes. Recovery identifies the candidate, site and prepared workspace,
including whether it was created by the request or adopted.

---

## Shared primary-site eligibility (LLMO-8295)

Sharing is off by default. An organization must explicitly enable
`LLMO/shared_primary_sites`; brand overrides do not enable this org-only gate.
While off, storage admission of new shared bindings, active-brand sub-workspace
changes and promotions returns `409` with `code: shared_sites_not_enabled`.
Qualified occupied targets are admitted through create/first-anchor, by-name
promotion, first-workspace provisioning and explicit re-point APIs, rather than
unconditionally rejected as `siteUrlTaken`. Unchanged existing shared upserts
preserve their bindings, including pending brands that remain pending.
Enable sharing only after the successor RPCs are released and deployed and
the required operational and pipeline proofs are approved.

Before a new binding, active-brand sub-workspace change, re-point or promotion is admitted, every
non-deleted primary owner must have effective `LLMO/serenity=true` and a distinct
`semrush_sub_workspace_id`. The organization must have a `semrush_workspace_id`.
Brand-scoped Serenity flags override the organization Serenity flag, not the
organization-only sharing switch. Pending owners count. Provisioning preflight
may admit a candidate before it receives a workspace; final active persistence
requires the candidate's distinct workspace. Deleted owners and arbitrary
`brand_sites` citation links do not determine primary ownership.

An ineligible request returns `409` with `code: shared_site_not_eligible`.
New sharing additionally requires a current backend-published qualification for
the exact environment, organization, site and existing-owner cohort, including
approved classic weekly/daily/manual/queued/retry retirement evidence.
Missing, revoked or changed qualification returns
`503 shared_site_qualification_unavailable`; an unavailable RPC or unreadable
admission state returns `503 shared_site_admission_unavailable`. No owner is
guessed and there is no direct-write fallback.
Transient admission failures include `retryable: true`. Missing RPC functions
or an RPC-incapable client instead return `shared_site_admission_unavailable`
with explicit `retryable: false`; deploy compatible capability before retrying.
Missing or revoked qualification does not recover automatically: restore
qualification before retrying, and follow partial-state recovery instructions
rather than blindly repeating vendor preparation.

Preflight runs before vendor provisioning or Semrush URL propagation. It is
point-in-time admission, not a reservation across vendor HTTP calls. The common
transactional writer revalidates admission and the exact candidate identity/version
before persisting the binding. This opt-in API seam does not narrow the broad
same-organization direct database policy or replace the legacy RPC.
Single-owner legacy and genuinely site-only eligibility policy is retained;
their binding writes still require compatible RPC capability and exact versions.

An unchanged-site/status pending workspace-pointer checkpoint can persist after
vendor creation without reauthorizing activation. The subsequent active
transition independently revalidates rollout and qualification; rejection
retains truthful pending recovery, not activation success. First-workspace
provisioning on an already-active shared brand is not an unchanged re-save and
must pass admission before vendor work.

Primary-owner verification includes pending rows and uses a minimal projection.
The subsequent active-brand lookup for single-owner URL propagation supplies
the complete DTO and aliases; these are intentionally separate contracts.
Shared URL immutability remains the safety policy until a separately reviewed
fan-out design exists. Rollout owners must verify LLMO-8301 and pipeline guards
before enablement; no production rollout or backfill is part of this change.

### Admission codes and rollout criteria

Clients must distinguish the rejection reason, not key on one generic "taken site" code:

| Code | Contract |
| --- | --- |
| `siteUrlTaken` | Retained legacy exclusive-site conflict mapping; not the admission rule for qualified occupied targets. |
| `shared_sites_not_enabled` | A new shared admission or relevant promotion requires an org rollout gate that is off. |
| `shared_site_not_eligible` | Sharing policy rejects owner Serenity/workspace eligibility. |
| `brand_stale_write` | The candidate identity/version changed; reload before retrying. |
| `brand_name_conflict` | A fresh/provisioned create conflicts with an existing identity. |
| `shared_site_qualification_unavailable` | HTTP 503: qualification is missing, revoked, changed or cannot be read. |
| `shared_site_admission_unavailable` | HTTP 503: the transactional admission service or state is unavailable. |
| `siteUrlTaken` | Retained legacy unique-constraint compatibility denial, not the qualified-sharing policy or a fallback write. |

The source-only [LLMO-8301 admission matrix](../llmo-8301-binding-admission.md)
records the real controller/PostgREST/PostgreSQL proof, exact dependencies and
remaining release holds. Acceptance includes positive sibling create, activation
and re-point, disabled-rollout vendor non-mutation, qualification/identity changes
during vendor work and compatibility of unchanged shared writes. A deleted or
replaced draft cannot silently become a fresh active identity after provisioning
was skipped: the writer rejects the stale identity/version.

Already-provisioned re-saves continue to accept valid legacy market/prompt inputs
without creating a market or prompts, with an informational diagnostic and no
market/project/prompt-generation result. This preserves re-save compatibility
rather than adding a new `400`/`409`; the market-creation endpoint owns that work.

Late create rejection after provisioning includes `provisioningPending: true`
and scoped `recovery`. Late re-point failure includes
`primarySiteUpdateIncomplete: true`, `semrushSyncPending: true` and scoped
`recovery`; the binding is unverified until reloaded. Neither response promises
external rollback, automatic workspace cleanup or successful binding.
Serenity `/serenity/activate` performs pre-vendor admission and preserves its
existing late 409 and pending/502 or active/207 partial-state responses, including
per-market results and any prepared workspace. Post-vendor admission failures
also preserve `code`, boolean `retryable` and `provisioningPending: true`.
Reload authoritative state before scoped recovery; the envelope does not queue
a primary-binding retry job or guarantee a matching UI action.
Shared/linked execution guards remain until compatible deployed consumers and
durable A-only/B-unchanged evidence are qualified under LLMO-8403.

---

## GET /v2/orgs/:spaceCatId/brands

Returns all non-deleted brands for the organization, sorted alphabetically by name.

The existing organization listing retains its bounded FACS visibility reads
(first 100 normalized groups and the first 500 grants per subject scope).
It can return `200` with a partial visible set when those bounds are exceeded.
It does not opt into the complete, candidate-scoped visibility contract used by
site discovery. Group overflow and grant-count changes therefore do not introduce
new listing errors or sequential candidate-page work. Database lookup failures
remain explicit errors. Complete organization-wide visibility is a separate
compatibility change, not part of this discovery slice.

**Query parameters:**

| Parameter | Type | Description |
|-----------|------|-------------|
| `status` | string | Filter to a specific status (`active`, `pending`, `deleted`). Omit to return all non-deleted brands. |

**Response:**

```json
{
  "brands": [ /* array of brand objects */ ]
}
```

---

## GET /v2/orgs/:spaceCatId/brands/:brandId

Returns a single brand. `brandId` must be a UUID (name lookup is not supported for GET).

**Response:** Brand object (see data model above).

---

## POST /v2/orgs/:spaceCatId/brands

Creates a brand. Uses `organization_id + name` as the upsert conflict key — posting a brand with an existing name updates it instead.

Only an omitted `status` defaults to `active`. A provided value must be exactly
`active` or `pending`; other values (including `deleted`, mixed-case strings,
`null` and empty strings) return `400` before controller organization/storage reads or
vendor work.

An existing active, provisioned brand is resolved before any create-only Semrush
provisioning. Its UUID, primary site and sub-workspace are preserved, including
when shared-primary-site admission is disabled. Re-saving it does not provision a
new sub-workspace or initial market; use the market API to add markets. First
anchors, promotions and genuine workspace changes still require admission.
An active anchored brand without a workspace must pass transactional admission
using its persisted site/UUID before either provisioning path. Its own binding
is not a conflict. Sharing with another owner requires organization-scoped
`LLMO/shared_primary_sites=true`, eligible Semrush identities and current
qualification. Rejected preflight admission performs no vendor mutation; the
final write independently revalidates eligibility and the binding snapshot.
Flat re-saves and already-provisioned workspace reuse are unchanged.
The upstream writer's binding class is non-null, including legacy blank pointers:
such pointers are preserved rather than repaired or replaced by by-name POST.
First-workspace provisioning applies only to a null/absent saved binding. Its
conditional write retains the saved UUID and fails with `brand_stale_write` if
another request claims a different binding first; it does not retry onto that
workspace. Provisioning carries its pre-vendor binding snapshot to storage:
a different allocated/saved workspace or deletion of the provisioned identity
returns `409 brand_stale_write`, rather than silently discarding the allocated
workspace. Convergence on the same allocated workspace is accepted under an
exact binding fence. A different same-name identity retains `brand_name_conflict`.
The saved anchor determines ownership admission, not the initial market's tracking
URL: that market's domain and normalized primary URL still come from the request's
`urls`. A different incoming `baseSiteId` does not re-point an existing anchor.
No URL-to-anchor alignment is inferred by this preflight.
An explicit `status: pending` request skips new workspace provisioning, but an
active brand cannot be demoted through this by-name POST: storage returns
`409 brand_status_demotion_not_allowed`. Intentional demotion uses the dedicated
`PATCH /v2/orgs/:spaceCatId/brands/:brandId/status` endpoint.
Malformed Semrush create inputs return `400` before ownership preflight.

An existing pending Slack-onboarding draft retains `pending` on an omitted or
`active` status enrichment re-save. Admission, storage and provisioning use that
same effective status: the request does not promote it or create a workspace,
market, project or prompt-generation job, even on an unchanged shared anchor.
Its persisted UUID, primary site, workspace and provenance are retained; the
response remains `201` with the pending brand. Market/prompt inputs are still
validated; valid create-only inputs are ignored with an informational diagnostic,
not saved for later execution. Use authenticated Serenity activation with
`completeOnboarding: true` for Slack draft provisioning and approval.

Malformed inputs intentionally retain their existing `400` contract before
identity discovery, even when that discovery would find a preserved Slack draft.
With omitted or `active` status, a supplied `semrushMarket` requires a primary
URL; `generatePrompts: true` also requires non-empty `semrushModelIds`. An explicit
`pending` request skips those provisioning-only URL/model checks but still requires
valid market/language inputs. Deferred provisioning does not widen accepted input.

A successful explicit `pending` upsert also logs ignored market/prompt inputs. One
`[llmo-8295] brand upsert skips create-only market provisioning` event identifies
the reason as `slack_draft_pending`, `already_provisioned`, or `pending_requested`
for other explicitly pending requests. It is emitted only after `upsertBrand`
succeeds and uses the persisted brand ID, including on fresh creates. No skip event
is emitted without such inputs or on a rejected write, including a demotion `409`.
The storage preservation diagnostic shares the `[llmo-8295]` tag.
The persisted response `status: pending` is the machine-readable signal that no
activation happened: `201` confirms the enrichment write, not activation or a
queued provisioning job. No additional deferred flag is added to the response.

The pre-vendor identity snapshot is not a lock over vendor work. Concurrent soft
deletion, replacement or eligibility changes are rejected by the final atomic
identity/version/admission check, rather than resolving a fresh active identity.

Post-LLMO-8301 follow-up: evaluate whether all lifecycle changes on existing rows
should move from by-name POST to the dedicated status endpoint. That requires a
consumer inventory and a separately reviewed compatibility contract; existing
valid promotion and re-save behavior is not changed by this slice.

**Request body:**

| Field | Required | Description |
|-------|----------|-------------|
| `name` | yes | Brand name (unique per org) |
| `baseSiteId` | no | UUID of the primary site. An upsert preserves an existing anchor. New shared bindings require the eligibility rule above. If no anchor exists, status is forced to `pending`. |
| `status` | no | Exactly `active` or `pending`; defaults to `active` only when omitted. A new unanchored brand and an existing pending Slack draft remain `pending`. |
| `origin` | no | `human` (default) or `ai` |
| `description` | no | Free-text description |
| `vertical` | no | Industry vertical |
| `region` | no | Array of country codes |
| `urls` | no | Array of `{ value: string }` objects. Any URL is accepted (external domains included). The response annotates each entry with `onboarded` / `siteId` — see field notes above. |
| `socialAccounts` | no | Array of `{ url: string, regions?: string[] }` objects |
| `earnedContent` | no | Array of `{ name: string, url: string, regions?: string[] }` objects |
| `brandAliases` | no | Array of strings or `{ name: string, regions?: string[] }` objects |
| `competitors` | no | Array of strings or `{ name: string, url?: string, regions?: string[] }` objects |

**Idempotent retries (`Idempotency-Key`).** Send an optional `Idempotency-Key` header (trimmed, at most 256 characters; longer returns `400`; blank is treated as absent) so a retry of a create whose response was lost does not create a second brand or Semrush sub-workspace. The key is scoped to the organization. A retry whose first attempt already created the brand returns that brand with `201` and the response header `Idempotent-Replayed: true`; nothing is provisioned again, and the brand's own fields and child collections are re-applied from the request, so a first attempt that failed midway is repaired rather than replayed as-is. A replay is resolved before brand-name resolution. Its body omits `promptGeneration` (a replay does not report any generation job the original create started) and `publishPending` (transient provisioning output that is not persisted). Reusing a key with a different brand `name` returns `409` (`error: idempotencyKeyReused`). A key whose brand has since been deleted is ignored and never resurrects it. The key only takes effect on the Semrush create paths; for a flat-mode organization a retry relies on name resolution alone. Concurrent requests with the same key before the brand exists are not coalesced. Without the header behaviour is unchanged.

**Response:** Created/updated brand object (`201`, including an `Idempotency-Key` replay).

---

## PATCH /v2/orgs/:spaceCatId/brands/:brandId

Partially updates a brand. Only fields present in the request body are modified.

`brandId` accepts either a UUID or the brand's exact name (case-insensitive).

**Important:** All child arrays (`brandAliases`, `competitors`, `socialAccounts`, `earnedContent`, `urls`) use **full replace semantics** — when a field is present in the request body, all existing entries for that field are deleted and replaced with the submitted list. Omit a field entirely to leave it unchanged.

**Renames:** changing `name` adds the previous name to `brandAliases`, even when `brandAliases` is omitted or `null`, unless it is already an alias, the same request removes it, or the request sends `keepPreviousNameAsAlias: false`. For a brand with a Semrush sub-workspace, a rename also renames the own-brand benchmark in every market, except a market where another benchmark already uses the new name or alias, which keeps its current benchmark name. By default the old names stay as benchmark aliases, so AI answers that still use them keep counting; with `keepPreviousNameAsAlias: false` they are removed unless still one of the brand's aliases. When a market's publish collides with one already running, the edit waits for it to finish (up to about 5 seconds per market) and publishes again. A market whose publish is still pending after that, or that fails, is reported as follows; the brand row is saved either way: for an organization on the Serenity UI (`LLMO/serenity_ui`), the request returns `409` with code `publishPending` (or the Semrush error); otherwise it returns `200` with `semrushSyncPending: true`. The flag must be `true` or `false` (anything else returns `400`) and is not stored. A rename is refused with `403` while Serenity is inactive for the brand, and with `400` when combined with alias reconciliation planning.

**Note:** An explicit `baseSiteId` PATCH can set or re-point the primary site,
subject to same-org validation and shared-site eligibility. A pending brand may
clear its anchor with `baseSiteId: null`. `baseUrl` is read-only and stripped
from PATCH payloads.

**Request body:** Any subset of the brand fields listed in the POST section above,
except read-only `baseUrl`.

**Response:** Updated brand object (`200`), or `404` if not found.

When the default-off alias-planning gate is enabled for a Serenity sub-workspace
brand, an effective alias change has these additional outcomes:

- `200` includes `semrushSyncPending: true`, `semrushReconciliationJobId` and
  `semrushReconciliationMode: "plan-only"`. The brand is saved; the job only plans
  reconciliation and never writes or publishes vendor content.
- `400` rejects an alias change combined with URL, social-account, earned-content
  or competitor fields, or an actual primary-site switch, before saving. Save
  those edits separately. Unchanged aliases do not enqueue a new plan or suppress
  ordinary synchronization.
- `503` after a saved-brand enqueue failure returns
  `{ error: "reconciliationNotAccepted", message, brandSaved: true, brandId, semrushSyncPending: true }`.
  This is not the generic `code`/`x-error` error envelope: reload the saved brand
  before retrying rather than assuming the write failed. Request/configuration
  preflight failures are rejected before saving and do not report `brandSaved`.

See [guarded alias reconciliation planning](../serenity.md#guarded-alias-reconciliation-planning-llmo-8228)
for polling, blocked outcomes, recovery and enablement prerequisites. An unchanged
alias PATCH is not a fresh-plan retry operation.

---

## PUT /v2/orgs/:spaceCatId/brands/:brandId/prompt-preferences

Replaces the brand's job-owned `promptPreferences` (full replace; send `{}` to clear). Used by the prompt-preference mining job in llmo-data-retrieval-service.

**Access:** admin, or an S2S consumer holding the `brand:write` capability. Everyone else gets `403`.

**Request body:** `{ "promptPreferences": { ... } }` — a plain object of at most 100000 serialized characters, otherwise `400`.

**Does not move `updatedAt` / `updatedBy`.** `updatedAt` is the brand editor's optimistic-lock token (`expectedUpdatedAt` on PATCH), so a job write never makes an open editor fail with `409 brand_stale_write`. The write goes through the data-service RPC `wrpc_set_brand_prompt_preferences`.

**Response:** `200` with `{ "promptPreferences": { ... } }`, or `404` if the organization or brand is not found.

---

## PATCH /v2/orgs/:spaceCatId/brands/:brandId/brand-context

Customer edit of the brand-profile fields. Access is that of `PATCH /v2/orgs/:spaceCatId/brands/:brandId` plus LLMO product access (as `GET .../brand-context`) and LLMO write permission, otherwise `403`; admins and authorized S2S consumers are exempt. Both checks run before any brand lookup or write. `:brandId` must be a UUID.

```json
{ "brandTagline": "Designed for Life", "certifications": ["B Corp"], "supportChannels": [] }
```

- Only the fields sent change; send at least one. Unknown fields are `400` and named in the message. Control, invisible and bidirectional characters are stripped, then values are trimmed (lists are also de-duplicated case-insensitively); limits apply after that.
- Limits: `keyProducts` 200 items, `certifications` 50, `supportChannels` 20, `brandVoiceAttributes` 20, each item ≤ 200 characters; `brandTagline` ≤ 500 characters, `missionStatement` and `sustainabilityPosture` ≤ 2000.
- Each edited field becomes `customer` sourced and Mystique no longer overwrites it, even when cleared (`[]`, `""`, `null`). A field may also be the `{ "value": …, "source": … }` object a GET returns; `source` is ignored.
- `buyerPersonas` is a per-persona change, not the whole list: `{ "upsert": [{ "name", "description", "primaryProductLines", "topicPriorities" }], "remove": ["name"] }`. Names match trimmed and case-insensitively; remove runs before upsert; an upserted persona replaces the stored one in place, a new one is appended. Send at least one entry; at most 20 upserts, 20 removes and 20 stored personas (a list stored above 20 can still be reduced). `name` ≤ 200 characters, `description` ≤ 2000, each persona list ≤ 20 items of ≤ 200 characters; `null` for a description or list means omitted. The first edit labels the whole field `customer`, so Mystique stops refreshing the personas (including when emptied). Needs mysticat-data-service with persona support; until it is deployed the edit is `400`.
- Creates the Brand Context record when the brand has none; a brand without a website gets `400`.
- **Response:** `200` with the updated Brand Context (`GET .../brand-context` shape), read back from the writer so replica lag cannot show stale values. After a `buyerPersonas` edit, the merged list is in `identity.buyerPersonas` (its source in `fieldProvenance.buyer_personas`), so no further read is needed. `400` invalid input or a database rejection (fixed message, detail logged); `403` no access; `404` unknown or deleted organization or brand, or the edit is stored but the record is not active; `500` lookup or write failure (nothing is written when the lookup fails); `503` with `code: brand_profile_unavailable` while the database function is not deployed.

---

## GET / PUT /v2/orgs/:spaceCatId/brands/:brandId/brand-context/text

`GET` returns `{ approved: { text, approvedAt, approvedBy, source }, suggestion, showSuggestion, reviewedFingerprint, reviewedAt }`. `approved.source` is `customer` (written or edited by the customer) or `ai_generated` (the customer accepted the AI suggestion and saved it unedited, so the UI can show a "Generated" badge); it is `null` when there is no approved text.

`PUT` body: `{ "text", "expectedApprovedAt", "fingerprint"?, "source"? }`.

- `source` is `customer` (default) or `ai_generated`; any other value, including `null`, is `400`. `ai_generated` requires a valid `fingerprint` and non-empty text, otherwise `400`. The API does not compare the text with the suggestion; the caller sets `ai_generated` only for an unedited accept.
- The source is stored with the text and cleared when the text is cleared.
- **Response:** `200` with the `GET` shape, read back. If the read-back fails after the save committed, `approved` carries the saved `text`, `approvedAt` and `source` (`approvedBy` is `null`). `409` stale `expectedApprovedAt`.

---

## POST /v2/orgs/:spaceCatId/brands/:brandId/brand-context-prefill

Writes a generated `brandContext` while the customer does not own it (LLMO-8282, LLMO-9424). mystique calls it at the end of an `a_brand_context` run to pre-fill the Brands Management "Brand context" field with its template.

**Access:** admin, or an S2S consumer holding the `brand:write` capability (so the writer does not need `organization:write`). Everyone else gets `403`.

**Request body:** `{ "brandContext": "..." }`. Unsafe control/invisible/bidi characters are stripped and the value is trimmed; it must still be non-empty and at most 4000 characters, otherwise `400`.

**Never overwrites the customer.** A blank brand that was never pre-filled gets the draft and the `brands.brand_context_prefilled_at` marker. A draft still `brandContextStatus: pending` (no save has changed or cleared it) is replaced by a different text; a customer save that lands first wins. The marker holds the time of the last prefill write. A customer value (`active`), a cleared draft (clearing sets `active`) or the same text is left alone: the call returns `{ "prefilled": false }` and changes nothing. A successful write sets `brandContextStatus` to `pending` and `updatedBy` to `brand-context-prefill`, and moves `updatedAt`. An editor that saves with `expectedUpdatedAt` from before the prefill gets `409 brand_stale_write` instead of erasing the draft; a save without `expectedUpdatedAt` overwrites it, and old text it sends back counts as the customer's (`active`). Editors that show `brandContext` should send `expectedUpdatedAt`.

**Response:** `200` with `{ "prefilled": true | false, "reason": "..." }` (`first_draft`, `redrafted`, `cleared`, `customer_text`, `same_text` or `saved_concurrently`), or `404` if the organization or brand is not found or the brand is deleted.

---

## DELETE /v2/orgs/:spaceCatId/brands/:brandId

Soft-deletes a brand by setting `status = 'deleted'`. The brand remains in the database and can be retrieved with `?status=deleted`.

`brandId` accepts either a UUID or the brand's exact name (case-insensitive).

**Response:** `204 No Content` on success, `404` if not found.

---

## Primary-site brand discovery

`GET /v2/orgs/{spaceCatId}/sites/{siteId}/brands` returns
`{"brands": [...]}` containing the caller-visible active primary owners as V2
brand objects, including UUIDs. Ownership uses `brands.site_id` within the
organization, not citation, linked-site or market-mirror relationships. A valid
site with no active owners returns `200 {"brands":[]}`. Storage, access and
incomplete-result failures are errors, never empty discovery.
Results are ordered by ascending brand UUID, not name or creation order, so
pagination and sibling identity do not depend on naming or insertion order.
Plural discovery intentionally does not apply the v2 onboarding-mode gate:
v1-mode organizations can receive persisted active owners or an empty list.
This does not change the deprecated singular route's gate.
Visibility queries are narrowed to discovered candidates and fully paged with
verified counts. Restricted sessions requiring group-grant filtering with more
than 100 valid groups fail explicitly rather than silently dropping later groups.
That failure retains HTTP `500` for compatibility and includes
`code: brand_discovery_group_limit_exceeded`. It is a credential-scope limit,
not a transient outage: retrying unchanged credentials will not help. Use an
appropriately authorized service identity or organization-wide viewer, or
reduce the session's group membership before retrying.
Both plural and singular discovery use these complete visibility reads; a
restricted singular caller can therefore receive an explicit failure where the
previous bounded lookup returned a partial visibility decision.

The deprecated singular `.../brand` route retains its v2-mode gate and returns one
visible owner or `404`. Multiple owners return logged `409 brand_site_ambiguous`
without candidate metadata. Cardinality is evaluated before visibility filtering,
so a restricted grant cannot select one owner from an ambiguous site.
This deliberately reveals only the existence of multiple active primary owners
to a caller authorized for the organization who passes site checks, including
a caller with no brand grants. It does not reveal candidate names, IDs or counts.
Human API/auth signoff on that tradeoff is required before merge; evaluating
cardinality after visibility would violate the approved identity contract.
That review must also cover the broader admission/status distinction: zero-grant
organization members can reach controller responses such as plural `200` with an
empty visible list or singular `404`, instead of secondary admission's `403`,
and the organization/site `403`/`404` distinction. Empty plural visibility does
not prove that no primary owners exist.

**Schema dependency:** `brands_base_site_unique` currently prevents a second
active primary owner for the same organization/site. Plural and singular-409
behavior prepare the read contract for a separately approved shared-owner schema
migration; this PR does not remove that index, change primary-binding writes,
backfill data or enable sharing. Multi-owner through-API fixtures drop and restore
the index only in the disposable integration database, not a deployed environment.

**Authorization proposal:** the existing platform secondary-resource ADR requires
any-related-brand admission for resolved site resources; it does not already
permit admit-and-defer for these discovery collections. The
[local implementation proposal](../decisions/011-site-brand-discovery-collection-authorization.md)
pins the two GET handlers and their controller checks. Human architecture/auth
approval is required before merge; this note is not approval of a platform ADR
exception and does not change the authoritative architecture repository.

**Track A is preferred:** pass a definitive `(siteId, brandId)` to brand-scoped
APIs and validate brand-site membership. A brand can have multiple sites, so
primary-owner discovery is not a substitute for membership validation. `/brands`
is transitional discovery; it does not enable automatic site-wide fan-out
(Track B). All consumers must migrate away from singular site-based identity.

Consumers deliberately fanning out must use the plural route with an authorized
service identity that can discover every relevant sibling. Planning and fan-out
belong in Mystique, not this API. This does not enable sharing or replace the
separate eligibility, Elements, URL-protection and scheduling rollout slices.

S2S consumers need `brand:read` and a tenant-scoped session token naming
the target customer's IMS organization through `POST /auth/s2s/login`. The
consumer's own `org` claim alone does not grant customer access. See the
[S2S access guide](../s2s/SEMRUSH_SERENITY_ACCESS_GUIDE.md) for the session flow.

Singular controller invocations emit `deprecated-singular-route-used` with
response status, auth type and registered consumer ID/client ID where available.
Tokens, headers, profiles, user identities and candidate brands are not logged.
Unattributed callers remain an explicit bucket. Telemetry failures emit
`deprecated-singular-route-telemetry-failed` and do not replace the API response.
There is no removal date or Sunset header. Remove the route only after all
consumers migrate, usage is zero for an agreed observation window, telemetry is
healthy and human review authorizes removal. Also check gateway/auth logs for
requests rejected before the controller; zero controller events alone is not
proof of zero legacy traffic.

---

## Prompts

Prompt management endpoints are documented separately. See [Prompts Management API](./prompts-management-api.md) for full details on listing, creating, updating, and bulk-deleting prompts scoped to a brand.

---

## Error Responses

| Status | Condition |
|--------|-----------|
| 400 | Missing or invalid `spaceCatId` (not a UUID); missing `brandId` or `name` |
| 403 | User does not have access to the organization |
| 404 | Organization not found; brand not found |
| 409 | Sharing is disabled (`shared_sites_not_enabled`), eligibility is not met (`shared_site_not_eligible`), or identity/version/name conflicts require reload or correction |
| 503 | PostgREST/admission unavailable, including missing or changed qualification; admission fails closed |
| 500 | Unexpected storage error |

---

## Authentication & Access

- Requires LLMO product entitlement and organization membership (validated via `AccessControlUtil`)
- Routes are registered in `src/routes/index.js` under the `v2/orgs` prefix

---

## Related APIs

- [Prompts Management API](./prompts-management-api.md) — Prompt CRUD scoped to a brand
- [Categories API](./categories-api.md) — Org-level category management
- [Opportunities API](./opportunities-api.md) — LLMO opportunities scoped to a brand
- [Brand Presence Stats API](./brand-presence-stats-api.md) — Visibility statistics per brand
- [Topics & Topic Prompts API](./topics-api.md) — Brand presence analytics by topic (read-only)
