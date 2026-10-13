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
| PUT | `/v2/orgs/:spaceCatId/brands/:brandId/prompt-preferences` | Replace the brand's job-owned `promptPreferences` (admin or S2S `brand:write`) |
| POST | `/v2/orgs/:spaceCatId/brands/:brandId/brand-context-prefill` | Write a generated `brandContext` once per brand, only while it is blank (admin or S2S `brand:write`) |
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
    { "name": "Microsoft", "url": null, "regions": [] },
    { "name": "Canva", "url": "https://canva.com", "regions": ["US"] }
  ],
  "siteIds": ["c2473d89-e997-458d-a86d-b4096649c12b"],
  "updatedAt": "2026-01-02T00:00:00Z",
  "updatedBy": "user@adobe.com"
}
```

**Field notes:**
- `baseSiteId` — UUID of the brand's primary site. Optional on create; **immutable** once set (ignored on PATCH). Must be unique per organization (409 if already taken). Brands created without `baseSiteId` are forced to `pending` status.
- `baseUrl` — read-only, resolved from `baseSiteId` (the site's `base_url`). Not accepted on write.
- `status` — `active` (default), `pending`, or `deleted`; use `pending` for brands awaiting review. Forced to `pending` if `baseSiteId` is not provided on create.
- `origin` — `human` (default) or `ai`
- `region` — ISO 3166-1 alpha-2 country codes for unbound Brandalf brands. Empty for every brand with a non-null `semrushSubWorkspaceId`, independently of status and rollout flags.
- `urls` — brand URLs, optionally with paths (e.g. `https://adobe.com/products`). Every submitted URL is persisted to `brand_urls` regardless of whether its base resolves to a registered site. Each response entry carries:
  - `value` — the submitted URL, normalized via `composeBaseURL`.
  - `onboarded` — **response-only, ignored on input.** `true` when the URL's base matches a `sites` row in the organization (those URLs also populate `brand_sites` and feed CDN / Search Console config). `false` for external-only URLs. Legacy brands created before LLMO-4435 have no `brand_urls` rows; in that case the response falls back to expanding `brand_sites` and all entries are implicitly `onboarded: true`.
  - `siteId` — **response-only, ignored on input.** UUID of the matching site when `onboarded: true`; absent / `null` otherwise.
  - Multiple paths under the same base URL share one `brand_sites` row.
- `socialAccounts` — `url` and `regions` are persisted and returned; `platform` sent by the UI is discarded
- `earnedContent` — `name`, `url`, and `regions` are persisted and returned
- `brandAliases` — each entry includes `name` and `regions`; accepts plain strings or `{ name }` objects on write
- `competitors` — each entry includes `name`, `url` (nullable), and `regions`; accepts plain strings or `{ name }` objects on write
- `siteIds` — read-only, resolved from `urls` via the `brand_sites` join table
- `promptPreferences` — **job/admin-only** object of mined prompt-generation preferences (structure / phrasing / topic / branding / products / prompt_examples), written wholesale by the prompt-preference mining job over S2S and consumed by prompt generation. Defaults to `{}`. Read-only on POST/PATCH (silently stripped, for every caller); set it with `PUT /v2/orgs/:spaceCatId/brands/:brandId/prompt-preferences`.
- `brandContext` — customer-editable claims-extraction context (≤ 4000 characters; blank is stored as `null`). While it is blank, mystique may pre-fill it with a generated draft through `POST /v2/orgs/:spaceCatId/brands/:brandId/brand-context-prefill`, at most once per brand (the durable `brands.brand_context_prefilled_at` marker): a customer who clears the draft does not get it back. Such a write has `updatedBy: "brand-context-prefill"`.

**Semrush-bound configuration:** supplied brand `region` and alias, competitor,
social, earned and associated-brand `regions` are accepted but stored and returned
as empty arrays. Every applicable configuration entry participates in every project,
subject to URL, identity and vendor constraints. Reads normalize historical region
values without writing a backfill; review mutations normalize only the touched row.
Omitted or null child collections are preserved, including discovered/rejected rows.
Candidate review writes use the parent binding embedded in the writer response
and reconcile only the reviewed row when bound, rather than relying on a replica
pre-read.
Specialized alias and competitor reads embed the parent binding in the same
PostgREST query as their child rows, so activation cannot leave region masking
based on an earlier parent snapshot.
For `PATCH /v2/orgs/{spaceCatId}/brands/{brandId}/socials/status`,
`PATCH /v2/orgs/{spaceCatId}/brands/{brandId}/competitors/status`, and
`PATCH /v2/orgs/{spaceCatId}/brands/{brandId}/associated-brands/status`, failed
candidate-region reconciliation rejects the request even if its status change has
already persisted. The status and reconciliation writes are not an aggregate
transaction.
Project geography, activation gates and prompt regions remain unchanged. The
prompt-region removal guard continues to apply to unbound Brandalf brands only.
Normal edits propagate bound configuration across eligible markets without
historical configuration-region filters; historical backfill and fleet resync
remain separate work under LLMO-8329.
Slack-onboarded drafts remain pending during Brandalf enrichment; their stored
binding still determines configuration-region normalization. Ordinary pending
approval, Slack onboarding completion and market provisioning persist the
Semrush binding and empty parent regions through the same writer adapter.
Activation succeeds only after the status and primary-site write returns a persisted
brand. A missing write result follows the incomplete-activation path with per-market
results preserved: Slack drafts remain pending with HTTP 502, and already-active
brands retain their status with HTTP 207.
Activation routes `409 brand_stale_write` through the same incomplete path; a retry
re-reads state server-side before the guarded write. Permanent name and site-ownership conflicts return HTTP 409
with `error: brand_duplicate_active_name` or `error: brand_site_org_mismatch` and
corrective messages. `brand_base_site_conflict` produces
`409 serenityActivationSiteConflict`, requiring a different primary URL. These
terminal conflicts preserve the brand's status and per-market results; an
already-active brand is not reported as pending.
The pointer-only model-save fallback without the binding writer emits
`SERENITY_BINDING_WRITER_MISSING`; it does not guarantee empty parent regions.
PATCH writes select the bound or unbound configuration through writer-side binding
predicates. A mismatched replica binding triggers one attempt with the opposite
predicate, retaining the same `expectedUpdatedAt` constraint. The writer response
controls child normalization and the returned timestamp; replica lag in the
binding class alone does not cause a stale-write conflict. Echoed status/name
fields remain subject to the guard-snapshot fence. A timestamp conflict or a
binding transition between both attempts is rejected with `409 brand_stale_write` before replacing
child rows. By-name upserts use the same bounded binding-class writer attempts
and normalize children from the writer response. Fresh identities use INSERT,
so a same-name row hidden by replica lag is not overwritten; ordinary creates
return `409 brand_stale_write` and provisioned creates return
`409 brand_name_conflict`. Only unprovisioned creates resurrect visible deleted
rows, with fresh anchoring and a deleted-status writer fence. A provisioned create
conflicting with a deleted row's reserved name returns `409 brand_name_conflict`;
ownership-scoped compensation empties only its request-created workspace.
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
child writes, allowing the existing ownership-scoped provisioning compensation to
empty only the workspace created by that request.

---

## GET /v2/orgs/:spaceCatId/brands

Returns all non-deleted brands for the organization, sorted alphabetically by name.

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

**Request body:**

| Field | Required | Description |
|-------|----------|-------------|
| `name` | yes | Brand name (unique per org) |
| `baseSiteId` | no | UUID of the primary site for this brand. Immutable once set. Unique per org (409 if taken). If omitted, status is forced to `pending`. |
| `status` | no | `active` (default) or `pending`. Forced to `pending` if `baseSiteId` is not provided. |
| `origin` | no | `human` (default) or `ai` |
| `description` | no | Free-text description |
| `vertical` | no | Industry vertical |
| `region` | no | Array of country codes |
| `urls` | no | Array of `{ value: string }` objects. Any URL is accepted (external domains included). The response annotates each entry with `onboarded` / `siteId` — see field notes above. |
| `socialAccounts` | no | Array of `{ url: string, regions?: string[] }` objects |
| `earnedContent` | no | Array of `{ name: string, url: string, regions?: string[] }` objects |
| `brandAliases` | no | Array of strings or `{ name: string, regions?: string[] }` objects |
| `competitors` | no | Array of strings or `{ name: string, url?: string, regions?: string[] }` objects |

**Response:** Created/updated brand object (`200`).

---

## PATCH /v2/orgs/:spaceCatId/brands/:brandId

Partially updates a brand. Only fields present in the request body are modified.

`brandId` accepts either a UUID or the brand's exact name (case-insensitive).

**Important:** All child arrays (`brandAliases`, `competitors`, `socialAccounts`, `earnedContent`, `urls`) use **full replace semantics** — when a field is present in the request body, all existing entries for that field are deleted and replaced with the submitted list. Omit a field entirely to leave it unchanged.

**Note:** `baseSiteId` is immutable — if the brand already has a `baseSiteId`, any value sent via PATCH is silently ignored. If the brand does not yet have a `baseSiteId`, it can be set via PATCH (subject to uniqueness validation). `baseUrl` is read-only and stripped from PATCH payloads.

**Request body:** Any subset of the brand fields listed in the POST section above (except `baseSiteId` which is immutable once set, and `baseUrl` which is read-only).

**Response:** Updated brand object (`200`), or `404` if not found.

---

## PUT /v2/orgs/:spaceCatId/brands/:brandId/prompt-preferences

Replaces the brand's job-owned `promptPreferences` (full replace; send `{}` to clear). Used by the prompt-preference mining job in llmo-data-retrieval-service.

**Access:** admin, or an S2S consumer holding the `brand:write` capability. Everyone else gets `403`.

**Request body:** `{ "promptPreferences": { ... } }` — a plain object of at most 100000 serialized characters, otherwise `400`.

**Does not move `updatedAt` / `updatedBy`.** `updatedAt` is the brand editor's optimistic-lock token (`expectedUpdatedAt` on PATCH), so a job write never makes an open editor fail with `409 brand_stale_write`. The write goes through the data-service RPC `wrpc_set_brand_prompt_preferences`.

**Response:** `200` with `{ "promptPreferences": { ... } }`, or `404` if the organization or brand is not found.

---

## POST /v2/orgs/:spaceCatId/brands/:brandId/brand-context-prefill

Writes a generated `brandContext` once per brand, only while the brand's current value is blank (LLMO-8282). mystique calls it at the end of an `a_brand_context` run to pre-fill the Brands Management "Brand context" field with its template.

**Access:** admin, or an S2S consumer holding the `brand:write` capability (so the writer does not need `organization:write`). Everyone else gets `403`.

**Request body:** `{ "brandContext": "..." }`. Unsafe control/invisible/bidi characters are stripped and the value is trimmed; it must still be non-empty and at most 4000 characters, otherwise `400`.

**Never overwrites, and only once.** One conditional update writes the draft and stamps `brands.brand_context_prefilled_at`, only while `brand_context IS NULL AND brand_context_prefilled_at IS NULL` and the brand is not deleted. So a value the customer saved first wins, and a customer who clears a pre-filled draft never gets it back. Either way the call returns `{ "prefilled": false }` and changes nothing. A successful write sets `updatedBy` to `brand-context-prefill` and moves `updatedAt`. An editor that saves with `expectedUpdatedAt` from before the prefill gets `409 brand_stale_write` instead of erasing the draft; a save without `expectedUpdatedAt` overwrites it.

**Response:** `200` with `{ "prefilled": true | false }`, or `404` if the organization or brand is not found or the brand is deleted.

---

## DELETE /v2/orgs/:spaceCatId/brands/:brandId

Soft-deletes a brand by setting `status = 'deleted'`. The brand remains in the database and can be retrieved with `?status=deleted`.

`brandId` accepts either a UUID or the brand's exact name (case-insensitive).

**Response:** `204 No Content` on success, `404` if not found.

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
| 409 | `baseSiteId` is already assigned as the primary URL for another brand in this org |
| 503 | PostgREST service unavailable (V2 config requires Postgres) |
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
