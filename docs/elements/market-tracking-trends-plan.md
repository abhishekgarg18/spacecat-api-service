# Implementation Plan — `GET .../brand-presence/market-tracking-trends`

> Status: **Implemented.**
> Endpoint: `GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/market-tracking-trends`
>
> Companion reference: [`semrush-elements-api-reference.md`](./semrush-elements-api-reference.md)
> — read that first for the shared conventions (transport, definitions, service layer)
> this plan builds on.

Powers the **Competitor Comparison** chart (`CitationsMentionsTrendChart`) on the
`brand-presence-sr-ui` dashboard: a weekly time series of mentions and citations for the
tracked brand and each of its competitors. Also powers the Overview-SR KPI cards
(LLMO-6515) — the tracked brand's weekly Share of Voice / Brand Visibility /
Source Visibility (see §1a below).

> **Verified against the Brand Presence MFE.** The element mapping below was derived by
> observing the request/response shapes of the Semrush micro-frontend's "Market Tracking"
> chart (Mentions and Citations tabs) — not inferred from the migration wiki. The wiki's
> documented citations trend element (`b81af644`, domain-level) is **not** what this chart
> uses. All brand names and metrics in the examples below are synthetic.

---

## 0. API Reference

`GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/brand-presence/market-tracking-trends`

Auth: same as every other Elements-wrapper route (`authorizeOrg` — IMS/promise-token, org +
brand access, resolves the brand's Semrush workspace). FACS `llmo/can_view`; S2S `brand:read`.

### Query parameters (all optional)

| Param | Aliases | Default | Description |
|---|---|---|---|
| `startDate` | `start_date` | 28 days before today | Range start, `YYYY-MM-DD`. 400 if not a valid calendar date. |
| `endDate` | `end_date` | today | Range end, `YYYY-MM-DD`. 400 if invalid, or before `startDate`. |
| `model` | `platform` | `search-gpt` (via `resolveElementModel`) | AI model/platform filter. Unrecognized values fall back to the default. |
| `regionCode` | `region_code`, `region` | — | One region+language code (e.g. `US`) → a single Semrush `projectId` via `resolveRegionProjectId`; 404 if it matches no market. `all`/absent → aggregate across **every** project the brand owns. |
| `siteId` | `site_id` | — | Cross-check only: must match the requested active brand's primary site (`brands.site_id`); 400 otherwise, including citation-only or market-mirror links. The requested `:brandId` still selects the workspace; this does not itself narrow the query. |

This read-only membership check accepts independent active owners of one primary
site; it does not enable shared bindings. Sharing requires LLMO-8301's
authoritative policy rollout and uniqueness-index removal.

**Both or neither** (mirrors the URL-inspector handlers): if only one of `startDate`/`endDate`
is supplied, both are ignored and the full 28-day default range is used as a unit — a
half-supplied bound never pairs with the default's other half. The resolved span is capped at
**`MAX_RANGE_DAYS = 366`** (400 otherwise) to bound upstream fan-out.

Bucketing is controlled by the optional `granularity` param: `day` | `week` | `month`,
case-insensitive, mapped to Semrush `auto_bucketing` `date` | `week` | `month`. Any other
value is a 400. When omitted, the upstream payload stays weekly and the response is exactly the
original `{ weeklyTrends }` contract, so existing callers see no change.

### Granularity-aware fields (additive)

Only an explicitly supplied `granularity` (MCP sends `day`) opts in: the response is then
exactly `{ granularity, trends, pointsTotal, pointsReturned, truncated }`, with no duplicate
`weeklyTrends` array (even for `week`). Every `trends[]` row has the same keys for `day`, `week`
and `month`: `period` and `date` are both the raw Semrush bucket start `YYYY-MM-DD` (Semrush weeks
begin on **Sunday**, so a `week` period is the Sunday, e.g. `2026-09-06`, never an ISO week label).
There are no week-only fields. `trends` is capped to the latest 400 buckets (ascending order);
`pointsTotal`/`pointsReturned`/`truncated` report the cap.

The raw Semrush counts the legacy shape drops are surfaced verbatim (`null` when Semrush does
not send the field, never a fabricated 0). Enriched rows use only these explicit names; the
ambiguous legacy `mentions`/`citations` aliases are NOT repeated in `trends` (legacy
`weeklyTrends` keep them unchanged):

| Field | Raw source | Meaning |
|---|---|---|
| `mentionOccurrences` | TRENDS_MV `y__mentions` | Mention **occurrences** (legacy `mentions`) |
| `promptsMentioned` | TRENDS_MV `y__prompts_mentioned` | Distinct prompts with a brand mention (Semrush UI "Mentions") |
| `averagePosition` | TRENDS_MV `y__position` | Average mention position |
| `totalPrompts` | TRENDS_MV `y__total_num_prompts` | Brand-visibility denominator |
| `citationOccurrences` | MARKET_CITATIONS_TREND `y__mentions` | Citation **occurrences** (legacy `citations`) |
| `promptsCited` | MARKET_CITATIONS_TREND `y__prompts_with_mentions` | Distinct prompts citing the brand (Semrush UI "Citations") |
| `sourceTotalPrompts` | MARKET_CITATIONS_TREND `y__total_prompts` | Source-visibility denominator |

Enriched `competitors[]` carry `name` plus the same explicit count fields, `averagePosition`,
`shareOfVoice` and `visibility` (each `null` where Semrush did not return it for that legend)
— each competitor's own `y__sov`/`y__visibility` from the mentions (TRENDS_MV) element,
independent of the brand's `shareOfVoice`/`brandVisibility` above. `brandVisibility`/
`sourceVisibility` (the brand-only, bucket-level fields) are never added to competitors;
`competitors[].visibility` is a separate per-competitor field from the mentions element;
the citations element's per-competitor source visibility is now surfaced as
`competitors[].sourceVisibility` (citations `y__visibility`, re-verified 2026-10-13). Example
(2026-09-06 capture, US-en + US-es, search-gpt, day): Lovesac `mentionOccurrences` 5552 /
`promptsMentioned` 3104 / `totalPrompts` 7837; West Elm `mentionOccurrences` 1084 /
`promptsMentioned` 941.

```json
{
  "granularity": "day",
  "trends": [
    {
      "period": "2026-07-05",
      "date": "2026-07-05",
      "shareOfVoice": 0.42,
      "brandVisibility": 0.61,
      "sourceVisibility": 0.33,
      "mentionOccurrences": 900,
      "promptsMentioned": 410,
      "totalPrompts": 672,
      "citationOccurrences": 5000,
      "promptsCited": 222,
      "sourceTotalPrompts": 672,
      "averagePosition": 1.7,
      "competitors": [
        {
          "name": "Rival One",
          "mentionOccurrences": 150,
          "promptsMentioned": 90,
          "totalPrompts": 672,
          "citationOccurrences": 300,
          "promptsCited": 40,
          "sourceTotalPrompts": 672,
          "averagePosition": null,
          "shareOfVoice": 0.07,
          "visibility": 0.15
        }
      ]
    }
  ],
  "pointsTotal": 1,
  "pointsReturned": 1,
  "truncated": false
}
```

### Response shape

```json
{
  "weeklyTrends": [
    {
      "week": "2026-07-05",
      "weekNumber": 27,
      "year": 2026,
      "mentions": 900,
      "citations": 5000,
      "shareOfVoice": 0.42,
      "brandVisibility": 0.61,
      "sourceVisibility": 0.33,
      "competitors": [
        { "name": "Rival One", "mentions": 150, "citations": 300 },
        { "name": "Rival Two", "mentions": 120, "citations": 250 }
      ]
    }
  ]
}
```

- One entry per ISO week (`week` = the element's week-start `x`, `YYYY-MM-DD`), sorted ascending.
- `mentions`/`citations` are the **tracked brand's** own totals that week; each competitor's
  totals sit in `competitors[]` (sorted by mentions desc).
- `shareOfVoice`/`brandVisibility`/`sourceVisibility` (LLMO-6515) are the **tracked brand's**
  own weekly rate metrics (0–1 fractions), sourced from `y__sov`/`y__visibility` on the
  mentions element and `y__visibility` on the citations element (see §1a). Competitors never
  carry these fields — only mentions/citations.

### Error responses

| Status | `error` token | Cause |
|---|---|---|
| 400 | `invalidRequest` | `brandId` not a UUID; malformed/out-of-order dates; `siteId` doesn't belong to `:brandId` |
| 401 | `authenticationRequired` | Missing/invalid bearer (non-IMS caller with no `x-promise-token`) |
| 403 | `forbidden` | Caller lacks org access |
| 404 | `notFound` | Org/brand not found; brand has no Semrush workspace; `regionCode` matches no market |
| 502 | `elementsUpstreamError` | Non-auth Semrush upstream failure |
| 500 | `internalServerError` | Unexpected error |

---

## 1. Element mapping (confirmed against live payloads)

Both elements are `type: "line"`, `auto_bucketing: "week"`, with **no brand filter** — that is
what makes the response include one series per tracked competitor (competitors are tracked as
Semrush benchmarks). Each `blocks.lines[]` row is `{ legend, x, y__mentions, … }` where
`legend` is the brand/competitor **name** and `x` is the ISO week-start date.

| Chart metric | Element | Constant | Project filter col | Value field |
|---|---|---|---|---|
| Mentions | `b5281393-ee98-4c38-9ed5-3437b0c450c3` | `TRENDS_MV` (pre-existing) | `CBF_project` (singular) | `y__mentions` |
| Citations | `2e5a6f4e-f287-4951-a7e2-7e29981c86d8` | `MARKET_CITATIONS_TREND` (new) | `CBF_project` (singular — re-verified 2026-10-13; the earlier `CBF_projects` plural claim is **superseded**) | `y__mentions` |

> ⚠️ **`y__mentions` means different things per element.** In `TRENDS_MV` it is the mention
> count; in `MARKET_CITATIONS_TREND` the *same key* carries the **citation** count (Semrush
> reuses the generic field name). The transform maps `TRENDS_MV.y__mentions → mentions` and
> `MARKET_CITATIONS_TREND.y__mentions → citations`.

### 1a. Share of Voice / Brand Visibility / Source Visibility (LLMO-6515)

Both trend elements carry additional per-row fields beyond the mentions/citations count,
verified against the live element API — no new element, no payload change:

| KPI card | Element | Value field | Meaning |
|---|---|---|---|
| Share of Voice | `TRENDS_MV` | `y__sov` | Weighted visibility score (mentions + position + search volume). |
| Brand Visibility | `TRENDS_MV` | `y__visibility` | `prompts_mentioned / total_num_prompts`. |
| Source Visibility | `MARKET_CITATIONS_TREND` | `y__visibility` | `prompts_with_mentions / total_prompts`. |

All three are 0–1 fractions, only meaningful for the tracked brand's own `legend` row (the
competitor legends this endpoint already returns don't carry them). `transformMarketTrackingTrends`
reads them alongside `y__mentions` on the same brand row and defaults a missing field to 0 —
same defaulting rule as mentions/citations. The headline KPI number for each card is derived
**client-side** from this weekly series (end-vs-start); no server-side aggregate is added.

### Confirmed request payload (both elements)

```json
{
  "auto_bucketing": "week",
  "filters": {
    "simple": { "start_date": "2026-06-16", "end_date": "2026-07-15" },
    "advanced": { "op": "and", "filters": [
      { "op": "or", "filters": [{ "op": "eq", "val": "search-gpt", "col": "CBF_model" }] },
      { "op": "or", "filters": [
        { "op": "eq", "val": "<projectId1>", "col": "CBF_project" },
        { "op": "eq", "val": "<projectId2>", "col": "CBF_project" }
      ] }
    ] }
  }
}
```

Both elements use the **identical** payload, including the `CBF_project` singular project
column (the earlier claim that citations used `CBF_projects` plural, "confirmed against live
payloads", is **superseded** — re-verified 2026-10-13). Note: unlike the KPI/URL
elements, these trend elements take plain `start_date`/`end_date` in `simple` (not
`CBF_date__start`/`end`) and send **no** `comparison_data_formatting`.

---

## 2. Codebase changes

- **`src/support/elements/element-ids.js`** — new `MARKET_CITATIONS_TREND` constant.
- **`src/support/elements/definitions/market-tracking-trends.js`** (new) —
  `buildMarketMentionsTrendPayload` (`CBF_project`), `buildMarketCitationsTrendPayload`
  (`CBF_project` — same singular column, superseding the earlier `CBF_projects` plural claim),
  and `transformMarketTrackingTrends(mentionsRaw, citationsRaw, brandName)`
  which groups both `blocks.lines[]` by ISO week, splits the brand line
  (`legend === brandName`, case-insensitive) from competitor lines, and defaults a missing
  metric to 0. Exported from `definitions/index.js`.
- **`src/support/elements/elements-service.js`** — `getMarketTrackingTrends(workspaceId, {...})`
  fetches the two elements in parallel and returns `{ weeklyTrends }`. No per-week fan-out (the
  elements are already weekly-bucketed) and no per-competitor fan-out (`legend` carries them).
  `projectId` (single region) takes precedence over `projectIds` (aggregate all projects).
- **`src/controllers/elements.js`** — `getMarketTrackingTrends` handler (mirrors the URL
  Inspector handlers: `authorizeOrg`, `siteId` cross-check, optional-date validation with a
  28-day default via `defaultTrailingDateRange`, region→`projectId` resolution else all projects,
  `cachedOk`).
- **`src/routes/index.js`**, **`src/routes/facs-capabilities.js`** (`llmo/can_view`),
  **`src/routes/required-capabilities.js`** (`brand:read`) — route registration + classification.

No new element UUIDs beyond `MARKET_CITATIONS_TREND`; `brandId` is already a classified LLMO
FACS brand resource.

## 3. Tests

- `test/support/elements/definitions/market-tracking-trends.test.js` — `transformMarketTrackingTrends`:
  brand/competitor split, week grouping, missing-metric → 0, case-insensitive brand match, and
  (LLMO-6515) `shareOfVoice`/`brandVisibility`/`sourceVisibility` present on the brand row only,
  defaulting to 0 when absent. (Payload builders remain `c8 ignore`d — untested POC code.)
- `test/support/elements/elements-service.test.js` — `getMarketTrackingTrends` (both element
  calls, merge, `projectId` precedence, error propagation).
- `test/controllers/elements.test.js` — auth reuse, date defaulting/validation, region
  resolution + 404, `siteId` cross-check, error mapping.
- `test/routes/index.test.js` — route registration.

## 4. Out of scope

UI wiring; Sentiment endpoints; day/month bucketing. Share of Voice / Brand Visibility /
Source Visibility are now in scope as of LLMO-6515 (§1a) — see the ticket's acceptance
criteria for what remains out of scope (server-side KPI aggregation, dedicated `simpleNumeric`
elements for exact MFE parity).
