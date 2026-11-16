# Semrush Elements API Wrapper — Reference Guide

> **Project Serenity** — SpaceCat wrapper layer over the Semrush Elements APIs for Brand Presence and URL Inspector dashboards.
>
> Wiki: https://wiki.corp.adobe.com/spaces/AEMSites/pages/3928196548/Project+Serenity+LLMO+x+Semrush+API+for+Brand+Presence+Data

---

## Table of Contents

1. [Overview](#overview)
2. [Entity Mapping](#entity-mapping)
3. [Upstream API Pattern](#upstream-api-pattern)
4. [Codebase Structure](#codebase-structure)
5. [Layer Responsibilities](#layer-responsibilities)
6. [Authentication](#authentication)
7. [SpaceCat Routes](#spacecatroutes)
8. [Adding a New Element](#adding-a-new-element)
9. [All Known Element IDs](#all-known-element-ids)
10. [Error Handling](#error-handling)
11. [Environment Variables](#environment-variables)

---

## Overview

The Semrush Elements APIs are a family of endpoints that power the Brand Presence and URL Inspector dashboards. All calls share a single URL template and POST method but differ in:

- **`elementId`** — a stable UUID that identifies the data type (never changes per org)
- **Payload** — data-type-specific filters, date ranges, pagination, and advanced filter expressions
- **Response** — typed and transformed before returning to the SpaceCat client

SpaceCat wraps these as standard `GET` REST endpoints, hiding the POST/payload complexity behind clean query-string parameters.

---

## Entity Mapping

| SpaceCat concept | Semrush concept | How it is resolved |
|---|---|---|
| Org (`spaceCatId`) | Root workspace (hierarchy only) | `resolveWorkspaceId(ctx, spaceCatId)` in `workspace-resolver.js` |
| V1 brand (`brandId`) | Exclusive child workspace | `resolveBrandWorkspace(ctx, spaceCatId, brandId)` in `workspace-resolver.js` |
| V2 project (`projectId`) | Live mapped non-root workspace | `brand_to_semrush_projects.semrush_workspace_id`, resolved by `resolveBrandWorkspace` |
| Location + Language | Project (`projectId`) | Surfaced in the filter-dimensions `regions` array as `semrush_project_id`; pass as `?projectIds=` in Phase 2 calls |

**Important invariants:**
- `elementId` UUIDs are Semrush-assigned and **never change** regardless of org, brand, or environment.
- Execution `workspaceId` is a v1 brand child or a v2 project's mapped workspace.
  The organization's `semrush_workspace_id` is hierarchy context, never an execution target.
- V2 requires the producer-owned mapping workspace column and live-row backfill before rollout.
- `projectId` values are discovered at runtime via the filter-dimensions `regions` array. Use the returned `semrush_project_id` field as `projectIds` in Phase 2 brand-scoped calls.
- SpaceCat stores the `brandId → semrushProjectId` mapping in `brand_to_semrush_projects` (`BrandSemrushProject` entity). This table is used to enrich filter-dimension regions with `spacecat_brand_id`, `geoTargetId`, and `languageCode`.

---

## Upstream API Pattern

All Semrush Elements calls follow this shape:

```
POST {SEMRUSH_PROJECTS_BASE_URL}/enterprise/pages/api/v3/workspaces/{workspaceId}/products/ai/elements/{elementId}/data
Authorization: Bearer <ims-access-token>
Content-Type: application/json

{ ...element-specific payload }
```

**Response envelope** (always):
```json
{
  "type": "columnBasedFilter | simpleNumeric | line | bar | table",
  "title": "",
  "blocks": { ...type-specific data },
  "config": { ...nullable metadata }
}
```

**Key payload features:**
- `comparison_data_formatting`: `"union"` (separate primary + comparison rows) or `"join"` (comparison columns merged into each row)
- `filters.simple`: Date ranges (`start_date`, `end_date`, `comparison_start_date`, `comparison_end_date`) and scalar filter shortcuts
- `filters.advanced`: Nested boolean filter tree (`{ op: "and"|"or", filters: [...] }`) with column expressions (`{ op: "eq"|"gte"|"lte"|"url_match", col: "CBF_*", val: "..." }`)
- `auto_bucketing`: `"date"` or `"week"` — groups time-series data by day or week
- `statistics`: Aggregate functions (e.g. `{ rowCount: { col: "*", func: "count" } }`)
- `pagination`: `{ limit, offset, sort_columns }`

**Note on shared UUIDs:** Some element UUIDs are reused for different dashboard sections with different payloads. For example, `b5281393` (TRENDS_MV) powers both the Aggregated Stats trends chart (row 9) and the Market Tracking Trends chart (row 11). Each usage gets its own definition file and service method.

---

## Codebase Structure

```
src/
├── controllers/
│   └── elements.js                       # ElementsController — route handlers + auth
│
└── support/
    └── elements/
        ├── element-ids.js                # All Semrush element UUID constants (ELEMENT_IDS.*)
        ├── errors.js                     # ElementsTransportError class
        ├── elements-transport.js         # Generic HTTP transport (single fetchElement method)
        ├── elements-service.js           # Service layer — one method per SpaceCat endpoint
        └── definitions/                  # Per-element payload builders + response transformers
            ├── index.js                  # Re-exports all definitions
            ├── brands.js                 # Row 1 — Brands filter dimension
            ├── markets.js                # Row 2 — Markets filter dimension
            └── topics.js                 # Row 3 — Topics (Tags) filter dimension
```

---

## Layer Responsibilities

### `element-ids.js` — UUID constants

Centralises all Semrush-assigned element UUIDs. Single source of truth so a future rename or UUID update touches exactly one file.

```js
export const ELEMENT_IDS = Object.freeze({
  BRANDS:   'b178ce4e-6471-4430-9a32-8228ce72b2e6',
  MARKETS:  '478968a7-8851-4daf-83f7-2e8fb6185ddc',
  // ...
});
```

---

### `errors.js` — Transport error class

```js
export class ElementsTransportError extends Error {
  constructor(status, message, body, requestInfo = {}) { ... }
  // .status, .body — upstream status and parsed body (body is logged server-side only)
  // .method, .endpoint, .workspaceId, .elementId — upstream request descriptor
  // .attempts, .durationMs, .upstreamRequestIds — retry, timing and allowlisted correlation data
}
```

---

### `elements-transport.js` — HTTP transport

Single method: `fetchElement(workspaceId, elementId, payload)`.

- Reads base URL from `env.SEMRUSH_PROJECTS_BASE_URL` (same secret used by the Serenity transport)
- Enforces HTTPS — throws `ErrorWithStatusCode(503)` if misconfigured
- Authenticates with the caller's IMS bearer token forwarded unchanged
- `AbortController` timeout defaults to 30 seconds and covers response headers plus complete body consumption — throws `ElementsTransportError(504)` on timeout
- Brand Claims overrides this to 20 seconds with no in-request 429 retry, keeping the synchronous route below API Gateway's integration ceiling; the consumer retries a failed page as a separate bounded request
- Parses response body as JSON (falls back to raw text)
- Throws `ElementsTransportError(status, message, body, requestInfo)` for non-2xx responses.
  `requestInfo` supplies the method, endpoint, workspace/element ids, attempt count, elapsed
  duration and allowlisted upstream request ids used in server-side diagnostics.

---

### `definitions/<name>.js` — Payload builder + response transformer

Each file exports exactly **two functions**:

| Export | Signature | Purpose |
|---|---|---|
| `build<Name>Payload(params)` | `(queryParams) → SemrushPayload` | Constructs the upstream POST body from SpaceCat query params |
| `transform<Name>Response(raw)` | `(rawResponse) → TypedResult` | Maps raw Semrush response to a typed SpaceCat-shaped object |

**Convention:** When an element UUID is reused for two different dashboard sections, create separate definition files (e.g. `trends-aggregated.js` and `trends-market-tracking.js`) with their own payload builders and transformers. The `ELEMENT_IDS` constant can point to the same UUID in both cases.

**Example — `brands.js`:**
```js
export function buildBrandsPayload({ model = 'search-gpt' } = {}) {
  return {
    comparison_data_formatting: 'union',
    filters: {
      advanced: { op: 'and', filters: [{ op: 'eq', val: model, col: 'CBF_model' }] },
    },
  };
}

export function transformBrandsToFilterDimensions(raw, spacecatBrands = []) {
  const brandIdByName = new Map(
    spacecatBrands.map((b) => [String(b.name ?? '').toLowerCase(), b.id]),
  );
  return (raw?.blocks?.value ?? []).map((item) => {
    const label = item.value ?? '';
    return {
      id: null,
      label,
      spacecat_brand_id: brandIdByName.get(label.toLowerCase()) ?? null,
    };
  });
}
```

---

### `elements-service.js` — Service layer

Composes transport + definitions. One method per logical SpaceCat endpoint. Method names describe **dashboard intent**, not the element UUID.

```js
export function createElementsService(transport) {
  return {
    async getUrlInspectorFilterDimensions(workspaceId, params, spacecatBrands = [], projects = []) {
      const [rawTopics, rawBrands, rawMarkets] = await Promise.all([
        transport.fetchElement(workspaceId, ELEMENT_IDS.TOPICS, buildTopicsPayload(params)),
        transport.fetchElement(workspaceId, ELEMENT_IDS.BRANDS, buildBrandsPayload(params)),
        transport.fetchElement(workspaceId, ELEMENT_IDS.MARKETS, buildMarketsPayload({})),
      ]);
      return {
        brands: transformBrandsToFilterDimensions(rawBrands, spacecatBrands),
        regions: transformMarketsToFilterDimensions(rawMarkets, projects),
        // topics, categories, page_intents, origins ...
      };
    },
  };
}
```

---

### `controllers/elements.js` — Controller

Factory function following the `SerenityController` pattern.

Two authorization helpers (Phase 1 implements `authorizeOrg` only):

| Helper | Used by | Resolves to |
|---|---|---|
| `authorizeOrg(ctx)` | Org-scoped routes (`/v2/orgs/:spaceCatId/serenity/*`) | `workspaceId` from org's `semrush_workspace_id` |
| `authorizeBrand(ctx)` *(Phase 2)* | Brand-scoped routes (`/v2/orgs/:spaceCatId/brands/:brandId/serenity/*`) | `subworkspaceId` from brand's `semrush_workspace_id` |

**`authorizeOrg` flow:**
1. Fetch `Organization.findById(spaceCatId)` — 404 if not found
2. `AccessControlUtil.fromContext(ctx).hasAccess(org)` — 403 if denied
3. `resolveWorkspaceId(ctx, spaceCatId)` — 404 if org has no `semrush_workspace_id`
4. Return `{ workspaceId }`

**Route handler pattern:**
```js
const listUrlInspectorFilterDimensions = async (ctx) => {
  try {
    const auth = await authorizeOrg(ctx);
    if (auth.error) {
      return auth.error;
    }
    const result = await buildService(ctx)
      .getUrlInspectorFilterDimensions(auth.workspaceId, extractQuery(ctx));
    return ok(result);
  } catch (e) {
    return mapError(e, log);
  }
};
```

---

## Authentication

The Semrush Elements APIs authenticate via the caller's **IMS access token**. The token is:

1. Extracted from the inbound `Authorization: Bearer <token>` header by `requireImsBearer(ctx)`
2. Forwarded unchanged to Semrush in the upstream `Authorization: Bearer <token>` header

No service-to-service credentials are involved — the user's own IMS token is the auth mechanism. `requireImsBearer` throws `ErrorWithStatusCode(401)` if the header is missing or if the caller used a non-IMS auth method (e.g. scoped API key).

---

## SpaceCat Routes

### Brand-scoped (implemented)

The endpoints below use `authorizeOrg`, which requires a non-root workspace.
V1 uses the brand's exclusive child workspace; an unprovisioned brand returns
409 `semrushProvisioningIncomplete`. V2 resolves a live project-mapping workspace,
narrowed by the requested project or market, and restricts reads to the brand's
mapped projects in that workspace. An ambiguous workspace selection returns 409.
The organization's parent workspace is never a fallback execution target.

| Method | Path | Controller | Description |
|---|---|---|---|
| GET | `/v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/url-inspector/filter-dimensions` | `listUrlInspectorFilterDimensions` | Filter dimensions for the URL Inspector dashboard, scoped to that brand |
| GET | `/v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/weeks` | `listWeeks` | Weeks with Brand Presence data, scoped to that brand |

> **Note:** The brand-, market-, and tag-selector data (formerly served by dedicated `/serenity/brands`, `/serenity/*/markets`, and `/serenity/*/tags` endpoints) is now provided by the existing Serenity APIs. Only the aggregated URL Inspector filter-dimensions endpoint is served by this Elements wrapper.

---

**Query parameters — `listUrlInspectorFilterDimensions`:**

| Param | Required | Description |
|---|---|---|
| `model` | No | AI model filter (default: `search-gpt`) |

---

**Response shape — `listUrlInspectorFilterDimensions`:**

Fetches Brands, Topics, and Markets elements in parallel (three upstream calls). Brands and regions are enriched with SpaceCat metadata.

```json
{
  "brands": [
    {
      "id": null,
      "label": "Adobe",
      "spacecat_brand_id": "3e3556f0-6494-4e8f-858f-01f2c358861a"
    }
  ],
  "regions": [
    {
      "id": "AU",
      "semrush_project_id": "5f0e8c91-dbd5-4b96-91e4-803fc920a589",
      "label": "AU-en",
      "spacecat_brand_id": "3e3556f0-6494-4e8f-858f-01f2c358861a",
      "geoTargetId": 2036,
      "languageCode": "en"
    }
  ],
  "topics": [
    { "id": null, "label": "2026 Calendar" }
  ],
  "categories": [
    { "id": null, "label": "ACN - Acrobat" }
  ],
  "page_intents": [
    { "id": "COMMERCIAL", "label": "commercial" }
  ],
  "origins": [
    { "id": "human", "label": "human" }
  ]
}
```

> `brands.spacecat_brand_id` is resolved by case-insensitive name match against SpaceCat brands for the org.
> `regions` are enriched from `brand_to_semrush_projects` joined on `semrushProjectId`.
> `page_intents.id` is uppercased; `label` is kept as-is from Semrush.
> `regions.id` and `brands.id` are `null` — use `semrush_project_id` / `spacecat_brand_id` as stable identifiers.

---

### Brand Presence granularity, Total Responses and Prompt Rankings

These routes proxy raw Semrush Brand Presence metrics so consumers never call semrush.com
directly. All use `authorizeOrg` (FACS `llmo/can_view`, S2S `brand:read`). The full
request/response contract is in `docs/openapi/serenity-api.yaml`.

**`granularity` (`day` | `week` | `month`):** maps to Semrush `auto_bucketing` `date` | `week` |
`month` (verified against live raw Elements calls; the payload builders forward `day` → `date`).
Any other value returns 400. On the pre-existing routes the param is an explicit opt-in: when it is
omitted, the upstream bucketing keeps its original value and the response is the exact legacy shape
(no `granularity`, `trends` or points metadata). MCP always sends it.

- **Weeks begin on Sunday** (Semrush bucketing). In every explicit-granularity row `period` is the
  raw bucket start `YYYY-MM-DD` (for `week`, the Sunday), never an ISO week label. The legacy
  `weeklyTrends` rows keep their original `week`/`weekNumber`/`year` fields.
- **Uniform rows:** `trends` rows have the same keys for `day`, `week` and `month`. There are no
  week-only fields. Market tracking rows use only the explicit counts (`mentionOccurrences`,
  `promptsMentioned`, `totalPrompts`, `citationOccurrences`, `promptsCited`, `sourceTotalPrompts`,
  `averagePosition`), with no ambiguous `mentions`/`citations` aliases; competitors use the same
  names. Legacy `weeklyTrends` keep `mentions`/`citations`.
- **Point cap:** explicit-granularity `trends` (market tracking, sentiment, KPI, source visibility,
  total responses) are capped to the latest 400 buckets, returned in ascending date order, with
  `pointsTotal`, `pointsReturned` and `truncated`.
- **KPI headlines:** `value`/`comparisonValue` are always whole-window aggregates. Granularity
  changes only the `trends` series.

| Route | Omitted (legacy) | Explicit `granularity` |
|---|---|---|
| `.../brand-presence/market-tracking-trends` | weekly, `{ weeklyTrends }` | `{ granularity, trends[], pointsTotal, pointsReturned, truncated }` (see `market-tracking-trends-plan.md`) |
| `.../brand-presence/sentiment-overview` | weekly, `{ metric, weeklyTrends }` | `{ metric, granularity, trends[], pointsTotal, pointsReturned, truncated }` |
| `.../brand-presence/kpi-headlines` | daily, exactly `{ value, comparisonValue }` per card | per card also `granularity`, `trends[{period,date,value}]` from `lineData` and the points metadata |
| `.../brand-presence/source-visibility-headline` | daily, exactly `{ value, comparisonValue }` | also `granularity`, `trends` and the points metadata |

| Method | Path | Controller | Element |
|---|---|---|---|
| GET | `/v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/total-responses` | `getTotalResponses` | `TOTAL_RESPONSES` |
| GET | `/v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/prompt-rankings` | `listPromptRankings` | `BRAND_URLS` → `PROMPTS_BY_TOPIC` |

Both routes require a validated non-root execution workspace. V1 uses the brand's
own Semrush sub-workspace (Serenity-active brand with no sub-workspace → 409
`semrushProvisioningIncomplete`). V2 resolves the workspace from live owned project
mappings, without requiring the brand-level sub-workspace binding; a brand spanning
multiple workspaces requires an owned project selector. Root-equal targets return
409 `invalidRequest`. Both routes accept a
strict query allow-list (any other parameter → 400), require `startDate`/`endDate` together, and
count date ranges inclusively (`endDate - startDate + 1` days).

- **Total Responses:** returns `{ granularity, trends: [{ period, date, value }], pointsTotal, pointsReturned, truncated, total, startDate, endDate }`.
  - `granularity` defaults to `day`. The range is at most 366 days inclusive.
  - Values are raw response counts. There is no comparison window. `total` sums every bucket.
  - Only `model`/`platform` and `projectId` filters are accepted: the raw element evidences no
    category or tag filter, so `category`/`tagPath` are rejected as unsupported.
  - The route is scoped to the brand's own (or a caller-selected, owned) Semrush projects and never runs unscoped.
- **Prompt Rankings:** returns one row per prompt × model × project.
  - The light `BRAND_URLS` hop is a single attempt with a 7s timeout. Each heavy `PROMPTS_BY_TOPIC`
    comparison fetch gets up to 20s with no retries, clamped to what remains of a 28s route budget
    (API Gateway's ~29-30s ceiling). If less than 5s remains, that fetch fails fast with 504
    `upstreamTimeoutBudgetExceeded` instead of starting a doomed call.
  - A brand with no resolvable name skips the `BRAND_URLS` hop and sends `[]` (never an
    unfiltered URL lookup).
  - One selected model is one `PROMPTS_BY_TOPIC` call. Every model (`platform` omitted or `all`)
    and several models fan out one call per model (LLMO-9185): the `ELEMENT_MODELS` catalog or the
    selected codes, at most 8 at a time (`PROMPT_RANKINGS_MODEL_CONCURRENCY`), rows concatenated in
    model order. The unfiltered all-models table of a large brand exceeded the byte cap (a
    1386-prompt brand has ~13.7k rows across 10 models, about 10 MB); one model's table is about a
    tenth of it. A model outside the catalog is read only when named in `platform`.
  - Any failed model fails the request closed, never with partial rows: no further model is
    requested, and the typed error names the failed models (`details.failedModels`, each with its
    code) and the unrequested ones (`details.skippedModels`).
  - Each heavy response is read with `maxResponseBytes` = `PROMPT_RANKINGS_MAX_UPSTREAM_BYTES`
    (default 8 MiB per call); a larger body fails with 502 `responseTooLarge`. The bodies of one
    request are also summed against `PROMPT_RANKINGS_MAX_AGGREGATE_UPSTREAM_BYTES` (default 24 MiB,
    three per-call caps); the model whose body crosses it fails with 502 `responseTooLarge`, the
    calls already in flight finish unreported and the unrequested models are skipped. Each body is
    transformed to rows and dropped as it arrives, so retained memory is the rows plus at most 8
    bodies in flight.
  - A body that resolves but is not a JSON object (empty, text, an array) fails that call with a
    502 (`fetchUsableElement`) instead of counting as an empty table; this also holds for the
    single-model call.
  - Upstream failures are typed (see [Typed upstream errors](#typed-upstream-errors-llmo-9185)).
  - The current window is at most 183 days inclusive, so current + comparison stay within 366 days.
  - Each row has current and comparison values, the comparison being the preceding equal-length period. The fields are mentions, citations, visibility, position (raw `-1` → `null`), sentiment and executions, plus each `*Diff`, along with `model` and `region`.
  - `platform` selects the upstream models with the prompt routes' vocabulary
    (`resolvePromptModels`, LLMO-9185): one model code, a UI platform alias, a comma-separated list
    of them (trimmed, translated, deduplicated), or `all`. Omitted, or `all` anywhere in the list,
    means every model. A well-formed code outside `ELEMENT_MODELS` is forwarded unchanged (no rows
    when Semrush has none), never replaced by `search-gpt`. A display name, an upper-case value, a
    blank value or list member, or a repeated `platform` key is a 400. There is no `model` alias
    on this route.
  - A list selects at most `PROMPT_RANKINGS_MAX_SELECTED_MODELS` = 12 distinct models (the size
    of `ELEMENT_MODELS`), counted after alias translation and deduplication; a longer list is a 400
    (`platform must select at most 12 distinct models, or all`) before any upstream call. Each
    selected model costs one call, on the shared admin key for S2S callers, and an unknown code's
    empty body never trips the byte budgets, so the count needs its own bound; at the catalog
    size no explicit list costs more calls than `all`.
  - `rowModel` filters the already-fetched rows by their display name (`model`, e.g. `Chat GPT`).
    It is a local post-filter: it never narrows the upstream query or its size.
  - Semrush has no server-side paging, so the server filters, sorts and pages the rows. The supported query params are `intent`, `topic`, `rowModel`, `search`, `sortBy` and `sortOrder`.
  - Validation is strict: an unknown `sortBy`, a `sortOrder` other than `asc`/`desc`, a `page`
    that is not an integer >= 0, or a `pageSize` outside 1..200 is a 400 (no clamping or fallback).
  - The response is always bounded: `pageSize` defaults to 20 and `page` is 0-based. It returns `total`/`hasMore` so exports can page.
  - The response echoes `startDate`/`endDate` and `comparisonStartDate`/`comparisonEndDate`.
    Paging and export clients must reuse the echoed `startDate`/`endDate` on every page.
  - **No cache (deliberate):** every page currently refetches the upstream table. A per-process
    cache of multi-MB, user-scoped payloads was rejected for now: it would need its own design for
    Lambda memory pressure and for cross-user/tenant isolation of the cache key.

### Phase 2 — Brand-scoped (subworkspace-level, not yet implemented)

These endpoints will use `authorizeBrand` and require `:brandId` in the path. Callers first read the filter-dimensions `regions` array to discover `semrush_project_id` values, then pass them as `?projectIds=uuid1,uuid2`.

| Method | Path | Description |
|---|---|---|
| GET | `/v2/orgs/:spaceCatId/brands/:brandId/serenity/mentions` | Mentions KPI card |
| GET | `/v2/orgs/:spaceCatId/brands/:brandId/serenity/visibility` | Visibility KPI card |
| GET | `/v2/orgs/:spaceCatId/brands/:brandId/serenity/citations` | Citations KPI card |
| GET | `/v2/orgs/:spaceCatId/brands/:brandId/serenity/trends-mv` | Mentions + Visibility trend |
| GET | `/v2/orgs/:spaceCatId/brands/:brandId/serenity/trends-citations` | Citations trend |
| GET | `/v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment` | Sentiment bar chart |
| GET | `/v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-movers` | Sentiment movers table |
| GET | `/v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-summary` | Competitor summary table |

---

## Adding a New Element

Follow these steps in order. Steps 1–4 are contained within `src/support/elements/` and require no cross-cutting changes.

1. **Add the UUID constant** to `src/support/elements/element-ids.js`:
   ```js
   MY_NEW_ELEMENT: 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx',
   ```
   If the new element reuses an existing UUID (same element, different payload/section), point to the existing constant — do **not** add a duplicate UUID.

2. **Create the definition file** `src/support/elements/definitions/my-new-element.js`:
   ```js
   export function buildMyNewElementPayload({ ...params }) {
     return { /* Semrush payload shape */ };
   }

   export function transformMyNewElementResponse(raw) {
     return (raw?.blocks?.data ?? []).map(item => ({ /* typed fields */ }));
   }
   ```
   Refer to `/Users/vivesing/Code/ClaudeMemory/Semrush-LLMO-API.md` for the exact payload and response shape.

3. **Export from the barrel** `src/support/elements/definitions/index.js`:
   ```js
   export { buildMyNewElementPayload, transformMyNewElementResponse } from './my-new-element.js';
   ```

4. **Add a service method** to `src/support/elements/elements-service.js`:
   ```js
   async getMyNewElement(workspaceId, params) {
     const payload = buildMyNewElementPayload(params);
     const raw = await transport.fetchElement(workspaceId, ELEMENT_IDS.MY_NEW_ELEMENT, payload);
     return transformMyNewElementResponse(raw);
   },
   ```

5. **Add a route handler** to `src/controllers/elements.js`:
   ```js
   const getMyNewElement = async (ctx) => {
     try {
       const auth = await authorizeOrg(ctx); // or authorizeBrand for brand-scoped
       if (auth.error) {
         return auth.error;
       }
       const result = await buildService(ctx).getMyNewElement(auth.workspaceId, extractQuery(ctx));
       return ok(result);
     } catch (e) {
       return mapError(e, log);
     }
   };
   ```
   Add to the `return` object at the bottom of `ElementsController`.

6. **Register the route** in `src/routes/index.js`:
   ```js
   'GET /v2/orgs/:spaceCatId/serenity/my-new-element': elementsController.getMyNewElement,
   ```

7. **Add or update the per-element reference doc** in
   [`docs/semrush-element-id-reference/`](../semrush-element-id-reference/). This is **required**
   for every new element UUID, and whenever an existing element's supported payload changes (e.g.
   a new filter param is added to its definition file):
   - File name: `<element-uuid>.md` (one file per UUID — if the UUID is shared across sections,
     see the `⚠️ Shared UUID` convention used in
     [`b5281393-ee98-4c38-9ed5-3437b0c450c3.md`](../semrush-element-id-reference/b5281393-ee98-4c38-9ed5-3437b0c450c3.md)
     and note it there instead of creating a second file).
   - Required sections, in this order (use the file above as the template):
     1. Header/metadata block (`Constant`, `Type`, `Status` if shared).
     2. `## What this element returns` — response shape, field-by-field.
     3. `## Supported payload` — every filter/param the builder accepts, plus a generated sample
        request payload (produce it by actually invoking the builder function — don't hand-write
        it).
     4. `## Sample response` — a real captured response, with any notable field behavior called
        out.
     5. `## Screenshot (Semrush Report Builder)` — a screenshot of the element as configured in
        Report Builder, saved to `docs/semrush-element-id-reference/images/<element-uuid>.png`
        and embedded via `![alt](./images/<element-uuid>.png)`.
   - A PR that adds a new element or extends a definition file's accepted params without a
     matching update here is incomplete.

---

## All Known Element IDs

Source: `src/support/elements/element-ids.js`

> **Surfaced endpoints:** `BRANDS`/`MARKETS`/`TOPICS` (rows 1–3) back the [URL Inspector Filter Dimensions](../llmo-semrush-apis/filter-dimensions-apis.md#1-list-url-inspector-filter-dimensions) endpoint; `WEEKS` (row 5) backs the [Weeks](../llmo-semrush-apis/filter-dimensions-apis.md#2-list-weeks) endpoint; `PROMPTS` backs the [Prompts (count)](../llmo-semrush-apis/filter-dimensions-apis.md#3-list-prompts) endpoint.

| Constant | UUID | Section | Row(s) |
|---|---|---|---|
| `PROMPTS` | `406ba6e0-0de2-475e-80d9-42fab8616032` | Prompts (count) | — |
| `BRANDS` | `b178ce4e-6471-4430-9a32-8228ce72b2e6` | Filter Dimensions | 1 |
| `MARKETS` | `478968a7-8851-4daf-83f7-2e8fb6185ddc` | Filter Dimensions | 2 |
| `TOPICS` | `ba3b19c1-22d4-460a-8dc3-1ff05c360852` | Filter Dimensions | 3 |
| `TOTAL_EXECUTIONS` | `a4defa1a-02f7-4443-b6ed-f2ca22b23402` | Filter Dimensions | 4 |
| `WEEKS` | `afa7458b-d34f-43d9-8cc5-e8794753551c` | Filter Dimensions | 5 |
| `MENTIONS` | `e1a6811b-d0c9-4d6f-8a29-290a32db863f` | Aggregated Stats | 6 |
| `VISIBILITY` | `2724878e-e0e9-4217-ad21-d6bcb7887a09` | Aggregated Stats | 7 |
| `CITATIONS_KPI` | `588054fe-b987-40f6-9360-b5673738bdfa` | Aggregated Stats | 8 |
| `TRENDS_MV` ⚠️ shared | `b5281393-ee98-4c38-9ed5-3437b0c450c3` | Aggregated Stats + Market Tracking | 9, 11 |
| `TRENDS_CITATIONS` ⚠️ shared | `b81af644-a8db-462b-a001-ecc1eedc0552` | Aggregated Stats + Market Tracking | 10, 12 |
| `SENTIMENT` ⚠️ shared | `f4153af8-6ce9-4058-8872-8a3cf11b9907` | Market Tracking + Sentiment Overview | 13, 14 |
| `SENTIMENT_MOVERS` | `ba62a018-03bc-40d8-8602-be24975dd4f0` | Sentiment Movers | 15 |
| `COMPETITOR_SUMMARY` | `6b0dc2ca-7c06-4c8d-b169-c49a2894eac8` | Competitor Summary | 16 |
| `SOV_PER_TOPIC` | `e4d7dc35-856b-4a69-8a32-2cfc7d2ef2b0` | Share of Voice | 17 |
| `SOV_BRAND_TOPIC` | `03e0dedd-ea2f-4e19-a0fa-d35cd9e3ee9f` | Share of Voice | 18 |
| `TOPIC_SENTIMENTS` | `324c9c6a-2f30-426c-9bce-d692b5a5e52b` | Topics | 19 |
| `TOPIC_MV_PROMPTS` | `0564b061-0985-4d1e-a3d9-0fc6f37b7ed9` | Topics + Search | 20, 26 |
| `CITATIONS_SOURCES` ⚠️ shared | `141adc88-830c-4801-a67d-f8a86d0a21f7` | Topics + Topic Prompts + Topic Details | 21, 23, 30 |
| `PROMPTS_BY_TOPIC` | `78864493-90a7-449a-89ab-1ba3d09a712e` | Topic Prompts + Prompt Rankings | 22 |
| `SOURCES` | `553cd819-d507-460d-a8ff-e34486bad3e1` | Topic Prompts | 24 |
| `SOURCES_DATES` | `404fb017-7e44-41ec-896f-7138f731da60` | Topic Prompts + Execution Sources | 25, 31, 35 |
| `PROMPT_AI_ANSWERS` | `45d6251f-15cd-4b33-a7f6-de97925e900e` | Prompt Details | 32 |
| `PROMPT_SOURCES` | `7db0df5c-6679-4495-8ea8-ef2dfd7e5251` | Prompt Details | 33 |
| `PROMPT_OWNED_CITATIONS` | `d9bf0ac6-24f9-4d98-a809-c0156d6636c0` | Prompt Details (owned citations) | — |
| `PROMPT_THIRD_PARTY_CITATIONS` | `d20ff7a8-a83a-483f-9adb-c86d26126987` | Prompt Details (third-party citations) | — |
| `PROMPT_VISIBILITY` | `f5230e00-b14f-4a52-bf89-2952ef7fe39b` | Prompt Details | 34 |
| `TOTAL_RESPONSES` | `15788215-fe6e-4017-b863-df4ae2b960b2` | Total Responses | — |

> ⚠️ **Shared UUID** — same element ID is used with different payloads for different dashboard sections. Each section gets its own definition file and service method.

---

## Error Handling

### `mapError` in `controllers/elements.js`

| Error type | Mapped response |
|---|---|
| `ErrorWithStatusCode` (e.g. 401 missing token, 404 org not found, 503 bad config) | Status from `e.status`, token from `e.code` or `errorTokenForStatus(status)` |
| `ElementsTransportError` with status 401 or 403 | `{ error: "forbidden", message: "Upstream authorization failed" }` — upstream URL never leaked |
| `ElementsTransportError` with status 404 | `{ error: "elementsNotFound", message: "Upstream returned not found for this element" }` with HTTP 404 — e.g. a brand sub-workspace with no data for the element; logged server-side, not retried by callers |
| `ElementsTransportError` with any other status | `{ error: "elementsUpstreamError", message: "Upstream request failed" }` with HTTP 502 |
| `ElementsTransportError` with status 504 (timeout) | HTTP 502 — logged server-side |
| Any other `Error` | `{ error: "internalServerError", message: "Internal server error" }` with HTTP 500 |

Upstream error bodies are **never forwarded to clients** — they are logged server-side only via `log.error`.

### Typed upstream errors (LLMO-9185)

`mapError` gives a client one `502 elementsUpstreamError` for a timeout, a rate limit and an
oversized body alike. A route opts into `mapTypedUpstreamError` to tell them apart; only
`prompt-rankings` does today, every other route keeps the table above.

| Failure | Response |
|---|---|
| `ElementsTimeoutError` (SpaceCat's own per-call timeout) or an upstream 504 | 504 `upstreamTimeout` |
| Upstream 429 left after the transport's retries | 429 `upstreamRateLimited`, `Retry-After` in whole seconds when Semrush sent a usable one, `Cache-Control: no-store` |
| `ElementsResponseTooLargeError` (the route's own byte cap) | 502 `responseTooLarge`, with a message naming the parameters that narrow the request |
| Anything else | as `mapError` (including 502 `elementsUpstreamError`, 404 `elementsNotFound` and the S2S admin-key 429 `semrushAdminRateLimited`) |

Messages are fixed strings; workspace ids, upstream URLs and bodies stay in the structured log line.

When a Prompt Rankings fan-out fails (`PromptRankingsModelsError`), each failed model gets its own
code (the table above, plus `upstreamTimeoutBudgetExceeded` for a call that could not start in
the budget and `elementsUpstreamError` for any other upstream status) and is logged with its model.
The response takes the first code present in the order `responseTooLarge`, `upstreamRateLimited`,
`upstreamTimeout`, `upstreamTimeoutBudgetExceeded`, `elementsUpstreamError`, names the models with
that code in its message, lists every failure in `details.failedModels` and the unrequested models
in `details.skippedModels`; a 429 carries the longest `Retry-After` among the rate-limited models.
A failure that is not about one model (upstream auth, not found, configuration, the S2S admin-key
rate limit, an internal error) keeps its `mapError` response.

---

## Environment Variables

| Variable | Source | Used by |
|---|---|---|
| `SEMRUSH_PROJECTS_BASE_URL` | Vault `dx_mysticat/<env>/api-service` | `elements-transport.js` `baseUrl()` — the Elements API base host (e.g. `https://www.semrush.com`) for regular (IMS-authenticated) callers |
| `SEMRUSH_ENTERPRISE_CLIENT_ID` / `SEMRUSH_ENTERPRISE_CLIENT_SECRET` | Separate Vault fields in `dx_mysticat/<env>/api-service` | Enterprise OAuth credentials for all machine AI/SEO Elements calls, including prompt-usage snapshots, eligibility fallback and S2S Brand Claims GET/latest; never `SEO_CLIENT_ID` / `SEO_CLIENT_SECRET` |
| `BRAND_CLAIMS_MAX_UPSTREAM_BYTES` | Optional environment override; default 8 MiB | Maximum decompressed `ba1264b1` response body read before the transport cancels and fails with 502 |
| `PROMPT_RANKINGS_MAX_AGGREGATE_UPSTREAM_BYTES` | Optional environment override; default 24 MiB | Bound on the sum of the per-model `PROMPTS_BY_TOPIC` bodies read for one all-models or multi-model Prompt Rankings request; the model whose body crosses it fails the request with 502 `responseTooLarge` |
| `PROMPT_RANKINGS_MAX_UPSTREAM_BYTES` | Optional environment override; default 8 MiB | Maximum decompressed Prompt Rankings `PROMPTS_BY_TOPIC` response body read per call (one call per model for all-models requests) before the transport cancels and fails with 502 `responseTooLarge` |
| `BRAND_CLAIMS_MAX_OUTBOUND_BYTES` | Optional environment override; default 5 MiB | Maximum Brand Claims API envelope measured as serialized UTF-8 bytes before response compression; exceeding it fails with 502 |

The Elements transport reuses the same `SEMRUSH_PROJECTS_BASE_URL` already configured for the Serenity (prompts/markets) transport for regular callers. S2S consumers (see [S2S Elements Access](#s2s-elements-access) below) use a different upstream gateway and credential entirely.

**Brand Claims response-feed authentication:** dated GET and `latest=true` discovery
use element `ba1264b1-7386-4f84-bed7-ab76f0f8f2b8`. Interactive execution reads use
the existing user IMS token-resolution flow: session-JWT callers must supply
`x-promise-token`, which is exchanged for an upstream IMS token. Interactive data
requests use `POST {SEMRUSH_PROJECTS_BASE_URL}/enterprise/pages/api/v3/workspaces/{workspaceId}/products/ai/elements/{elementId}/data`.
Only S2S consumers use Enterprise Styx OAuth. GET and latest discovery require
LLMO product access and entitlement before constructing the upstream transport,
preserving existing administrator access rules. The S2S token exchange is a
form-encoded POST to
`https://api.semrush.com/apis/v4-raw/auth/v0/oauth2/access_token` with the separate
Enterprise credentials, `grant_type=client_credentials` and explicit
`scope=enterprise.element-data.read`. S2S data requests use
`POST https://api.semrush.com/apis/v4-raw/entsol/pagemanager/v0/workspaces/{workspaceId}/products/ai/elements/{elementId}/data`,
a Bearer token and the unchanged bare payload, not `{ "render_data": payload }`.
Interactive data requests also use a Bearer token and the bare payload. Missing or
rejected user credentials never fall back to Enterprise OAuth, and neither path
falls back to legacy/PLG credentials.
Latest discovery probes one row per owned project to select the execution date,
then collects run IDs from full response pages of at most 250 rows. This internal
page size is independent of the dated GET endpoint's default and maximum of 500.
The 250-row size is a heuristic to reduce payload pressure, not a measured guarantee
that a page fits the upstream byte cap. Smaller pages require more sequential calls;
discovery must satisfy both its 20,000-row cap and its shared 25-second budget
(including date probes), so latency can exhaust the time budget before the row cap.
HEAD uses the existing prompt-usage snapshot instead of this element; its refresh
uses the same Enterprise OAuth credentials with product `seo`. See [Serenity architecture](../serenity.md#architecture) for token
lifetime, timeout and failure behavior.

Opt-in `latest=true&metadataOnly=true` uses global SEO project aggregate
`3e4a4ff3-2c1e-430c-b693-4e4669d0770b` instead. It uses the same Enterprise
credentials and bare `{filters: {typed_simple: {}}}` body in the existing configured
`SEMRUSH_PROMPT_USAGE_WORKSPACE_ID`. A two-hour S3 snapshot and five-minute warm
project-index revalidation need no new environment variables or DynamoDB table.
Only that aggregate permits 16 MiB decoded responses. Organization parent,
brand workspace and owned project bindings must all match before projection;
the daily all-model date is literal, can lag responses and carries no run IDs.
See [metadata discovery](../serenity.md#latest-claims-input) for freshness and failure semantics.

### S2S Elements Access

An S2S consumer holding the `brand:read` capability can call the corresponding Elements/brand-presence routes, like a regular user — there is no dedicated cross-tenant capability (no `organization:readAll`/`brand:readAll`) for this feature. Authorization works in two layers:

1. **Layer 1** (`s2sAuthWrapper`, `src/routes/required-capabilities.js`): the consumer's registered `capabilities` (in its `Consumer` DB row) must include the route's required capability, such as `brand:read`.
2. **Layer 2** (`authorizeOrgAccess` in `controllers/elements.js`): the same, **unmodified** `AccessControlUtil.hasAccess(organization)` check a human session-token user goes through. This checks whether the target `:spaceCatId`'s IMS org ID appears in the caller's own JWT `tenants` claim. An S2S consumer must be issued a session token (via `POST /auth/s2s/login`, naming the target customer's `imsOrgId`) for this to succeed — see `docs/s2s/SEMRUSH_SERENITY_ACCESS_GUIDE.md` for the full consumer-facing flow.

Brand Claims GET/latest additionally supplies the `LLMO` product code to this
check, enforcing the LLMO product header and entitlement before Enterprise OAuth.

Once authorized, the S2S upstream request shape differs from the regular (IMS) path:

| | Regular (IMS bearer) | S2S consumer |
|---|---|---|
| Base URL | `SEMRUSH_PROJECTS_BASE_URL` | Fixed `https://api.semrush.com` |
| Path | `/enterprise/pages/api/v3/workspaces/{workspaceId}/products/ai/elements/{elementId}/data` | `/apis/v4-raw/entsol/pagemanager/v0/workspaces/{workspaceId}/products/ai/elements/{elementId}/data` |
| `Authorization` header | `Bearer <ims-token>` | `Bearer <enterprise-access-token>` |
| Request body | `payload` | `payload` |
| Response shape | unchanged | unchanged |

`workspaceId` and `elementId` are the same values either way. The S2S vs. regular branch is decided once per request in `ElementsController.buildService()` (`ctx.attributes.authInfo.isS2SConsumer()`) and threaded into `createElementsTransport({ isS2SConsumer })`; `elements-service.js` is unaware of the distinction and calls `transport.fetchElement(...)` identically in both cases.

Missing or blank Enterprise credentials return a generic server configuration failure (503), not a caller authentication failure. Machine Elements never use `SEMRUSH_ADMIN_ELEMENT_API_KEY` or `SEO_API_BASE_URL`, even when configured. There is no API-key, PLG or IMS fallback after OAuth failure. The request-local provider coalesces token exchanges across calls on one transport. Immediate machine 429 forwarding and worker-local cooldowns remain, keyed by OAuth client identity; dedicated Claims GET retains its separate zero-retry behavior.

The ChatGPT Paid eligibility fallback deliberately uses machine OAuth even for human requests; Project Engine remains its first source when a promise token is available. Shared-workspace reads retain project scoping and failed lookups still prevent deployment. These data-source decisions do not relax caller authorization.

**Other routes depending on the Elements transport.** Two routes outside this controller also call `createElementsTransport`/`createElementsService` — both in `src/controllers/llmo/llmo-url-inspector.js` (`createUrlInspectorPromptsByUrlHandler`), and only conditionally (when the caller passes a `url` query param **and** the brand is Semrush-eligible; otherwise they fall back to Mysticat/Postgres data and never touch this transport):

- `GET /org/:spaceCatId/brands/all/brand-presence/url-inspector/prompts-by-url` — requires `organization:read` (returns org-wide, cross-brand data)
- `GET /org/:spaceCatId/brands/:brandId/brand-presence/url-inspector/prompts-by-url` — requires `brand:read` (`:brandId`-scoped, like the elements.js routes above)

Both have the same `isS2SConsumer` branch as `ElementsController.buildService()`: S2S callers skip IMS token resolution and use Enterprise OAuth. Human callers retain IMS. Authorization for the `all` variant goes through `getOrgAndValidateAccess` → `AccessControlUtil.hasAccess(organization, '', 'LLMO')` (same tenant-claim mechanism as the elements.js routes, plus an `x-product: LLMO` header check satisfied by calling via the LLMO host). DRS remains the intentional data-source fallback when Semrush is unavailable, not a credential fallback.
