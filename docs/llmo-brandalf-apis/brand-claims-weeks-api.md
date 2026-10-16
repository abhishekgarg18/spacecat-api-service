# Brand Claims Weeks API

Lists the ISO weeks (`YYYY-Www`) for which a Brand Claims run exists for a site, newest first. Used to populate a week selector in the Brand Claims UI so a customer can view historical runs instead of only the latest one.

Unlike the Brand Presence weeks API (which derives weeks from a database execution-date range), Brand Claims runs are delivered to S3 by the Mystique `claims_extraction` pipeline and stored per organization, brand and ISO week at `brand_claims/llmo/org_{organizationId}/brand_{brandId}/{YYYY-Www}/data.json.gz`. The organization is derived from the authorized site and the brand UUID is canonical lowercase. Localized siblings use `data.<locale>.json.gz`, e.g. `data.ja_jp.json.gz`. The routing site remains membership/auth context, never part of the new brand delivery key. Old same-brand reports under `brand_claims/llmo/{siteId}/brands/{brandId}/` remain readable through fallback. Legacy site-level runs live at `brand_claims/llmo/{siteId}/{YYYY-Www}/data.json.gz` and remain readable by requests without `brandId`. This endpoint discovers weeks directly from the applicable prefixes via `ListObjectsV2` (`Delimiter: '/'`). Requests with an explicit `brandId` also use PostgREST to authorize the brand before listing its S3 prefixes.

Per-brand FACS enforcement belongs to the shared wrapper, using the shared product flag and the request's normalized tenant identity rather than the JWT's enrollment snapshot. Existing internal-identity, internal-organization and IMS-without-FACS-claims bypasses apply. A disabled flag retains the existing bypass; propagated flag-client construction/evaluation errors return the shared fixed 503 without listing S3. A missing tenant on an enforced request is 403. The controller no longer mirrors the rollout/bypass policy or reevaluates the flag; it always retains brand organization, site-membership and lifecycle validation.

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
- The site must be resolvable and the caller must belong to its organization or have verified live LLMO delegation through `SiteImsOrgAccess`.
- An explicit `brandId` must be a brand of the site's organization that is not deleted and is linked to the site. An enforced resource-scoped caller needs `llmo/can_view` on that exact brand (else 403 before controller/storage). The controller retains unconditional membership/lifecycle validation (404, without distinguishing the invalid cases), including for org-wide and intentionally bypassed callers. Actual lookup failures return fixed 503 errors.

### Shared FACS classification (LLMO-8348)

The API's existing `llmoSiteToBrands` secondary resolver classifies these two site-scoped reads using `SITE_BRAND_DATA_ROUTES`. It reads the same `bodyData`-parsed selectors and shared `selectedBrandId` function as the Claims controller. It does **not** promote every site route to a brand resource.

| Request | Response scope | Enforced A-only view grant |
| --- | --- | --- |
| Claims, explicit A, no model | A | Allow |
| Claims, explicit B, no model | B | 403 before controller/storage |
| Claims, no brand/model | Independent site history | Existing any-member site grant |
| Claims, model only | Site model report | Existing any-member site grant |
| Claims, B + model | Site model report (model wins) | Existing any-member site grant |
| Weeks, explicit B, with or without model | B | 403 before controller/storage |
| Weeks, no brand | Independent site history | Existing any-member site grant |

UUID values normalize to lowercase; query names remain case-sensitive. Empty `brandId` remains unbound; whitespace-only `brandId` is invalid (400), matching existing validation. Invalid UUIDs, duplicate/array `brandId`, and invalid/duplicate/array retrieval `model` are 400; model precedence does not excuse an invalid brand selector. Mixed bracket/scalar collisions retain `bodyData`'s ordering semantics: a final parsed scalar is the sole authorization/response target; a final parsed array is rejected. Weeks ignores `model` as before. No classifier reparses the URL or picks a different array member from the controller.

An enforced selected-brand decision checks tenant/site organization, primary or customer-visible linked-site membership, non-deleted brand lifecycle, and the selected brand's capability, never a sibling grant. Invalid membership is 403 at this shared boundary; the controller retains its 404 membership/lifecycle validation for org-wide or intentionally bypassed requests. After the coordinator's passing shared-path/bypass regression matrix and a production-caller trace, the duplicate controller grant/flag logic is removed: grant admission belongs to the shared FACS seam, never a second controller decision.

The secondary resolver uses the shared `normalizeImsOrgId` helper and the wrapper's canonical tenant argument. Missing local organization/IMS metadata returns 403. A different caller tenant is accepted only through `AccessControlUtil.hasDelegatedSiteAccess`, the same read-only signed-claim plus live `SiteImsOrgAccess` predicate used by the controller ACL. Complete and truncated delegation lists retain their existing source-organization, product, site and expiry checks; an absent, revoked, expired or foreign delegation denies before brand-grant/storage access. The selected brand grant is still evaluated in the site's owning organization, never the agency organization. The controller revalidates delegation and handles product-header/entitlement checks, including a delegation revoked between checks; the resolver does not perform entitlement checks or their trial-user writes. PostgREST availability is checked only after owner/delegated authority is established. There is no guessed mapping between IMS tenant IDs and SpaceCat organization UUIDs.

| Existing bypass/admission | Selected-brand grant check | Controller organization/member/lifecycle checks |
| --- | --- | --- |
| Flag disabled for org | Bypassed | Retained |
| IMS without FACS claims | Bypassed | Retained |
| `FACS_EXCEPTION_INTERNAL_ORGS` | Bypassed | Retained |
| Admin, S2S admin/consumer, read-only admin | Bypassed | Existing controller policy retained |
| Legacy/scoped API key | Bypassed | Existing controller policy retained |
| Org-wide `llmo/can_view` | JWT admit | Retained |
| Enforced resource-scoped caller | Exact selected brand | Retained |

The shared wrapper's OPTIONS/non-governed/product-onboarding gates remain unchanged; Claims reads are LLMO-governed and LLMO is onboarded. The controller's real product-header check still denies a mismatched non-onboarded product (for example `x-product: aco`) before storage. IMS with FACS claims does not gain the no-claims bypass. Provider failures in selected-brand resolution return the fixed 503 `Brand authorization temporarily unavailable`; the local API adapter (`src/support/facs-wrapper.js`) preserves this error through the shared boolean resolver's otherwise-403 contract, without admitting a controller or exposing provider text. Structured internal diagnostics include the lookup stage and an allowlisted error name; the original cause is retained internally but never logged or serialized into the response. A separate `typed-secondary-error` adapter log records the actual substituted response status, distinguishing provider failures from ordinary authorization denials. Typed 400s use the standard `badRequest` helper, including its `x-error` header.

Sibling inventory: these are the two site-scoped reads whose query `brandId` selects brand-owned data. Brand Presence, URL Inspector and fanout reads already carry their brand in a path parameter. Site integrations/CDN, opportunities, sheet/data, traffic, config, Claims request and discovery retain their existing site or collection semantics; an incidental brand query does not reclassify them.

**KNOWN EXCEPTION / DEFERRED follow-up:** `POST /sites/:siteId/llmo/brand-claims/feedback` uses a **body `brandId` that selects a real brand-owned write**, not incidental site-shared data. Its existing site-any-member grant plus controller brand/site-membership check does not enforce the selected brand's grant. This preexisting selected-brand write-grant gap is not protected or fixed by the GET-only LLMO-8348 classifier and requires a separately scoped follow-up. Do not treat this inventory as proof that all site-scoped selected-brand writes are isolated.

Cross-service parity remains required with LLMO-8298 (`Mystique app/services/authz/resolution.py`): explicit A/B, no-brand history, model-only/combined selectors, normalized/invalid/duplicate input, membership, org-wide grants and intentional bypasses. This API-only change does not enable sharing or change the settled Semrush-first cohort (classic-dependent sites excluded; outside-cohort classic unchanged). Paired DEV evidence is still a pre-rollout gate.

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
