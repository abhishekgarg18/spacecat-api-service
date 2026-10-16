# Brand Claims Weeks API

Lists the ISO weeks (`YYYY-Www`) for which a Brand Claims run exists for a site, newest first. Used to populate a week selector in the Brand Claims UI so a customer can view historical runs instead of only the latest one.

Unlike the Brand Presence weeks API (which derives weeks from a database execution-date range), Brand Claims runs are delivered to S3 by the Mystique `claims_extraction` pipeline and stored per organization, brand and ISO week at `brand_claims/llmo/org_{organizationId}/brand_{brandId}/{YYYY-Www}/data.json.gz`. The organization is derived from the authorized site and the brand UUID is canonical lowercase. Localized siblings use `data.<locale>.json.gz`, e.g. `data.ja_jp.json.gz`. The routing site remains membership/auth context, never part of the new brand delivery key. Old same-brand reports under `brand_claims/llmo/{siteId}/brands/{brandId}/` remain readable through fallback. Legacy site-level runs live at `brand_claims/llmo/{siteId}/{YYYY-Www}/data.json.gz` and remain readable by requests without `brandId`. This endpoint discovers weeks directly from the applicable prefixes via `ListObjectsV2` (`Delimiter: '/'`). Requests with an explicit `brandId` also use PostgREST to authorize the brand before listing its S3 prefixes.

Per-brand FACS enforcement follows the current LLMO policy, using the shared product flag and the request's normalized tenant identity, rather than the JWT's enrollment snapshot. Existing internal-identity, internal-organization and IMS-without-FACS-claims bypasses apply. The shared LaunchDarkly client logs SDK initialization/evaluation failures and returns a disabled flag, bypassing the per-brand capability check just as the shared FACS wrapper does. Client-construction errors, missing tenant identity and propagated authorization errors return 503 without listing S3.

---

## API Paths

| Method | Path | Description |
|--------|------|-------------|
| GET | `/sites/:siteId/llmo/brand-claims/weeks` | Available Brand Claims weeks for the site |

**Path parameters:**
- `siteId` — Site ID (UUID)

---

## Query Parameters

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `limit` | integer | `15` | Maximum number of weeks to return, newest first. Clamped to `[1, 52]`. A missing or non-numeric value falls back to the default (no 400). |
| `brandId` | UUID | — | Brand whose weeks to list. If omitted, only the site-level weeks are listed; no brand is inferred from storage. An explicit `brandId` is authorized before any S3 call (see Access Control). |

---

## Query Details

With `brandId`, the handler lists both `brand_claims/llmo/org_{organizationId}/brand_{brandId}/` and the old `brand_claims/llmo/{siteId}/brands/{brandId}/` with `Delimiter: '/'`. For the active brand whose primary site is this site, when no other primary brand binding shares the site, it also lists the site prefix `brand_claims/llmo/{siteId}/`: that site-level history was delivered for this brand before brand-scoped delivery. It merges and deduplicates common-prefix folders that match `^\d{4}-W\d{2}$`. Without `brandId`, only the site prefix `brand_claims/llmo/{siteId}/` is listed. Other brands, including brands only linked to the site, never see site-level history. Because there is one folder per ISO week in each prefix, each listing stays far under the 1000-prefix S3 page limit (~19 years), so pagination is intentionally omitted; a truncated listing is logged as a warning. Zero-padded `YYYY-Www` sorts lexicographically, so the combined weeks are sorted as strings descending (newest first) and then sliced to `limit`. Failure of either listing returns 500.

**Data source:** S3 bucket `S3_BUCKET_NAME` (e.g. `spacecat-prod-importer`), prefixes `brand_claims/llmo/org_{organizationId}/brand_{brandId}/` and `brand_claims/llmo/{siteId}/brands/{brandId}/` (with `brandId`, plus `brand_claims/llmo/{siteId}/` for the site's primary brand) or `brand_claims/llmo/{siteId}/` (without).

**Rollout:** Mystique writes new deliveries only under the org/brand prefix. Historical reports in the old site/brand prefix remain discoverable and readable without migration: retrieval prefers the new object, then the old object for the same authorized brand and week. The site's primary brand additionally falls back to the site-level history; no explicit-brand request falls back to sibling-brand artifacts. This site-level fallback bridges history until LLMO-8352 backfills it into brand prefixes, which must happen before several primary brands can share a site (LLMO-8301). Legacy no-brand and model reads remain independent compatibility paths.

---

## Response Shape

```json
{
  "siteId": "9ae8877a-bbf3-407d-9adb-d6a72ce3c5e3",
  "brandId": "1b4e28ba-2fa1-11d2-883f-0016d3cca427",
  "weeks": ["2026-W17", "2026-W16", "2026-W15"],
  "count": 3
}
```

- `brandId` — the requested brand whose weeks were listed, or `null` when no `brandId` was given (site-level weeks are listed).
- `weeks` — ISO week identifiers (`YYYY-Www`), newest first, at most `limit` entries.
- `count` — number of weeks returned (equals `weeks.length`, not the total available).

`Cache-Control: private, max-age=7200` is set (read-only endpoint).

---

## Fetching a week's data

A returned week is passed straight back to the Brand Claims fetch endpoint:

```
GET /sites/{siteId}/llmo/brand-claims?week=2026-W17&brandId={brandId}
```

Pass the same `brandId` (or none) to the fetch as to the listing. For explicit brands, retrieval tries the new org/brand object first, then the old site/brand object for that week. For a requested locale, it tries localized then English siblings in the new folder before localized then English siblings in the old folder. For the site's primary brand, the site-level object (localized, then English) and, when no week exists at all, the flat file follow. Only missing objects trigger fallback, not storage errors. Both brand layouts report `layout: brand`; site-level objects report `site` and the flat file `flat`, whether or not a `brandId` was given. A `?date=<YYYY-MM-DD>` alternative (any date within the week) is also accepted; `week` wins when both are set. With no selector, the newest week folder across the applicable prefixes is selected. If that week has no matching object, retrieval returns 404 rather than silently serving an older week. See the OpenAPI spec (`llmo-brand-claims`) for full details.

---

## Sample URLs

**Default (up to 15 weeks):**
```
GET /sites/9ae8877a-bbf3-407d-9adb-d6a72ce3c5e3/llmo/brand-claims/weeks
```

**A specific brand:**
```
GET /sites/9ae8877a-bbf3-407d-9adb-d6a72ce3c5e3/llmo/brand-claims/weeks?brandId=1b4e28ba-2fa1-11d2-883f-0016d3cca427
```

**Limit to the 4 most recent weeks:**
```
GET /sites/9ae8877a-bbf3-407d-9adb-d6a72ce3c5e3/llmo/brand-claims/weeks?limit=4
```

---

## Access Control

- Requires LLMO product access for the site (same `getSiteAndValidateLlmo` gate as the other `/sites/:siteId/llmo/*` read endpoints).
- The site must be resolvable and the caller must belong to its organization.
- An explicit `brandId` must be a brand of the site's organization that is not deleted and is linked to the site (else 404, without distinguishing the cases). When FACS is enforced for the caller and the session does not carry `llmo/can_view` org-wide, the caller also needs `llmo/can_view` on that brand (else 403). If the brand cannot be checked, the request returns 503.

---

## Error Responses

| Status | Condition |
|--------|-----------|
| 400 | Invalid `siteId` (not a UUID) |
| 400 | S3 storage is not configured for this environment (missing client/bucket, or `NoSuchBucket`) |
| 400 | Invalid `brandId` (not a UUID) |
| 400 | LLMO is not enabled for the site |
| 403 | Caller does not have access to the site |
| 403 | Caller lacks `llmo/can_view` on the explicit `brandId` |
| 404 | Site not found |
| 404 | Explicit `brandId` unknown, deleted, outside the organization or not linked to the site |
| 500 | Server-side S3 error (e.g. `AccessDenied`, `SlowDown`) — details logged, not returned |
| 503 | Brand authorization could not be checked |
| 200 | Success (`weeks` is `[]` when no runs exist yet) |

---

## Related APIs

- [Brand Presence Weeks API](brand-presence-weeks-api.md) — the analogous week selector for Brand Presence (DB-derived).
- [Agentic Traffic Weeks API](agentic-traffic-weeks-api.md) — week selector for Agentic Traffic.

---

## Authentication

Requires valid authentication (JWT, IMS, or scoped API key with `site:read`) with access to the site's organization.
