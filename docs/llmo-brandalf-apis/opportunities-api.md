# LLMO Opportunities API

Returns LLMO opportunity data at the organization level. Provides an aggregated count across the org's sites, and a full listing of opportunities scoped to a brand or to all org sites. The org-wide count and listing cover the sites the caller may view: all org sites, unless FACS narrows the caller to specific brands (see [Authentication & Access](#authentication--access)). Data is sourced from the SpaceCat DynamoDB opportunity store. Opportunities are filtered to LLMO-relevant types: `isElmo` tag, `prerender` type, or `llm-blocked` type, with status `NEW` or `IN_PROGRESS`.

---

## API Paths

| Method | Path | Description |
|--------|------|-------------|
| GET | `/org/:spaceCatId/opportunities/count` | Total LLMO opportunity count across the org sites the caller may view |
| GET | `/org/:spaceCatId/brands/all/opportunities` | All LLMO opportunities across the org sites the caller may view |
| GET | `/org/:spaceCatId/brands/:brandId/opportunities` | LLMO opportunities for sites belonging to a specific brand |

**Path parameters:**
- `spaceCatId` — Organization ID (UUID)
- `brandId` — `all` (all org sites the caller may view) or a specific brand UUID

---

## Query Parameters

| Parameter | Aliases | Type | Default | Description |
|-----------|---------|------|---------|-------------|
| `siteId` | `site_id` | string (UUID) | — | Filter results to a single site. Must belong to the org (and the brand, for brand-scoped requests) and, on `count` and `brands/all`, be a site the caller may view. Returns 403 if not. A site FACS withholds from the caller is refused exactly like a site of another org. |

---

## Data Source & Filtering

Both endpoints query DynamoDB via the `Opportunity` data access model:

- **Site resolution:** `Site.allByOrganizationId(orgId)` for `brandId=all` and for `count`, narrowed to the sites the caller may view (see [Authentication & Access](#authentication--access)); `getBrandById` (PostgREST) for a specific brand
- **Opportunity fetch:** `Opportunity.allBySiteId(siteId)` per site, processed with controlled concurrency (max 5 concurrent)
- **LLMO filter:** An opportunity is included if any of the following are true:
  - `tags` contains `isElmo`
  - `type === 'prerender'`
  - `type === 'llm-blocked'`
- **Status filter:** Only `NEW` or `IN_PROGRESS` opportunities are included
- **siteId filter:** When provided, it is checked against the resolved (and, where applicable, FACS-narrowed) site list, which is then reduced to the single matching site before fetching opportunities

---

## Response Shape

### `GET /org/:spaceCatId/opportunities/count`

```json
{
  "total": 12,
  "bySite": [
    {
      "siteId": "c2473d89-e997-458d-a86d-b4096649c12b",
      "baseURL": "https://www.example.com",
      "count": 7
    },
    {
      "siteId": "a1b2c3d4-0000-4000-8000-000000000001",
      "baseURL": "https://blog.example.com",
      "count": 5
    }
  ]
}
```

### `GET /org/:spaceCatId/brands/:brandId/opportunities`

Each opportunity in the `opportunities` array is the standard `OpportunityDto` shape enriched with `siteBaseURL`.

```json
{
  "brandId": "019cb903-1184-7f92-8325-f9d1176af316",
  "brandName": "Example Brand",
  "total": 2,
  "opportunities": [
    {
      "id": "opp-uuid-1",
      "siteId": "c2473d89-e997-458d-a86d-b4096649c12b",
      "siteBaseURL": "https://www.example.com",
      "type": "prerender",
      "status": "NEW",
      "title": "Prerender opportunity detected",
      "description": "...",
      "tags": ["isElmo"],
      "origin": "AI",
      "data": {},
      "createdAt": "2026-01-01T00:00:00.000Z",
      "updatedAt": "2026-01-02T00:00:00.000Z"
    }
  ]
}
```

For `brandId=all`, `brandName` is `"All"`.

**Empty case.** When the org has no sites, or the caller may view none of them, `brands/all/opportunities` answers `200` with `{ "brandId": "all", "brandName": "All", "opportunities": [], "total": 0 }` and `opportunities/count` answers `200` with `{ "total": 0, "bySite": [] }`. No opportunity is read. A `siteId` is still refused with 403, since no site is in scope.

---

## Sample URLs

**Total count across all org sites:**
```
GET /org/44568c3e-efd4-4a7f-8ecd-8caf615f836c/opportunities/count
```

**Total count for a single site:**
```
GET /org/44568c3e-efd4-4a7f-8ecd-8caf615f836c/opportunities/count?siteId=c2473d89-e997-458d-a86d-b4096649c12b
```

**All opportunities across all org sites:**
```
GET /org/44568c3e-efd4-4a7f-8ecd-8caf615f836c/brands/all/opportunities
```

**All opportunities for a specific brand:**
```
GET /org/44568c3e-efd4-4a7f-8ecd-8caf615f836c/brands/019cb903-1184-7f92-8325-f9d1176af316/opportunities
```

**Opportunities for a specific brand, scoped to one site:**
```
GET /org/44568c3e-efd4-4a7f-8ecd-8caf615f836c/brands/019cb903-1184-7f92-8325-f9d1176af316/opportunities?siteId=c2473d89-e997-458d-a86d-b4096649c12b
```

---

## Error Responses

| Status | Condition |
|--------|-----------|
| 403 | User has no org access; `siteId` does not belong to the organization or brand, or is a site FACS withholds from the caller (`count` and `brands/all`) |
| 404 | Organization not found; brand not found (specific brandId only) |
| 400 | The org-wide `count` scope (the sites the caller may view) exceeds the 40-site limit for count requests; brand lookup requires PostgREST service but it is unavailable; unexpected error |
| 503 | `count` and `brands/all` only: the FACS site lookup is unavailable (the data service is not configured). Nothing is returned |
| 500 | Internal error fetching site list or opportunities; the FACS site lookup failed (nothing is returned, never an unfiltered answer) |

Site-level fetch failures (e.g. DynamoDB timeout for a single site) are logged as warnings and do not fail the overall request — the affected site contributes 0 to the count or is omitted from the listing.

---

## Authentication & Access

- Requires LLMO product entitlement and organization membership (validated via `AccessControlUtil`)
- FACS capability `llmo/can_view` (`src/routes/facs-capabilities.js`); S2S capability `brand:read` for all three routes (`src/routes/required-capabilities.js`)
- **Per-user site narrowing (FACS).** For a FACS-enrolled caller without an org-wide `llmo/can_view`, `facsWrapper` cannot resolve a brand on `brands/all/opportunities` and `opportunities/count`, so it defers to the controller, which narrows the org's sites to those the caller may view (the sites of the brands they hold `llmo/can_view` on; `resolveViewableSiteIds` in `src/support/facs-site-visibility.js`). The lookup runs once per request, before the `siteId` check and the 40-site count limit, so the limit applies to the narrowed list. A lookup that fails never falls back to the full list.
- No narrowing applies to administrators, read-only administrators, S2S callers, API-key callers (legacy and scoped), internal Adobe orgs, orgs whose LLMO FACS flag is off, direct IMS sessions without FACS claims, and callers whose JWT carries `llmo/can_view` org-wide: they get every org site, as before.
- `brands/:brandId/opportunities` is not narrowed by the controller: the wrapper enforces `llmo/can_view` on that brand (403 otherwise) and the controller reads only the brand's own sites.
- Brand-less sites are not viewable by a narrowed caller (their sites are derived from the brands they may view); the same scope applies to `GET /org/:spaceCatId/brands/all/opportunity-views` (see [Opportunity views](../opportunity-view/CONTRACT.md#opportunity-index)).

---

## Related APIs

- [Brand Presence Stats API](./brand-presence-stats-api.md) — Visibility statistics for Brand Presence
- [Filter Dimensions API](./filter-dimensions-api.md) — Filter options for Brand Presence
