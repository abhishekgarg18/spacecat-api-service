# Semrush AI Rankings dashboard

| Field | Value |
|-------|-------|
| **Status** | Draft |
| **Author** | Char |
| **Created** | 2026-11-11 |
| **Updated** | 2026-11-11 |
| **Decided** | — |
| **Approvers** | API and ABV MCP owners |

## Summary

Add curated SpaceCat APIs for the Semrush Enterprise **AI Rankings** dashboard. Adobe Brand
Visibility MCP will expose them through a recipe with thin proxies, as it does for Sentiment
Analysis ([sentiment-analysis-dashboard.md](sentiment-analysis-dashboard.md)) and Competitor
Performance ([competitor-performance-dashboard.md](competitor-performance-dashboard.md)). The
MCP receives no Semrush credentials and no raw Element access.

The goal is parity: the same sections, titles, descriptions, columns, column labels and default
visibility as the Semrush page, so an agent can describe the data exactly as a Semrush user sees
it.

## Problem statement

### Current state

The Semrush page has nine data widgets: four KPI tiles, a historical trend chart and four tables.
SpaceCat exposes none of them. The filter Elements are the Sentiment Analysis ones (brand, tags,
product, model, dates).

### Desired state

One authenticated SpaceCat route per widget group, plus a `/dashboard` route that returns every
section in its default view. Every section carries the verbatim Semrush title and description,
the filters it applied and those it ignored, and (for tables) a `columns` array with the exact
Semrush labels.

### Gap analysis

- Semrush labels are display strings ("Avg. Position", "Days with mention"). JSON keys must be
  stable identifiers, so the labels move into metadata.
- Semrush silently ignores some filters per widget. An agent must be told which filters shaped
  each section.
- Prompt Rankings takes 7–10 s live; Query Fan-Outs returns about 7 MB unpaginated.

## Goals and non-goals

### Goals

- Return every section of the page with Semrush's titles, descriptions, column labels, sub-column
  labels, formats, default sort, page sizes and default visibility.
- Keep the Sentiment/Competitor Performance query grammar, authorization and error model.
- Bound every Element call in time and size.

### Non-goals

- Model-release notes from the separate `…/products/ai/notes/data` endpoint (empty in every
  capture). The trend's own `notes` block is returned.
- Row actions, drill-down links and CSV export.
- Changing the shared Elements transport.

## Proposed solution

### Architecture

```text
ABV MCP recipe
  -> thin ABV split-form handler
  -> authenticated SpaceCat GET route
  -> AccessControlUtil and FACS checks
  -> brand sub-workspace and project resolution
  -> server-owned Element request builder (definitions/ai-rankings.js)
  -> AI Rankings service (ai-rankings-service.js)
  -> existing Elements transport
  -> Semrush Elements API
```

### Public routes

All routes use `/v2/orgs/:spaceCatId/brands/:brandId/serenity/ai-rankings`.

| Route | Purpose | Element calls |
|---|---|---|
| `GET /filters` | Markets, models, tags, dates, and bounded brand and product choices | Filter Elements (≤ 5) |
| `GET /dashboard` | All nine sections in layout order, tables on their first page | 9 |
| `GET /kpis` | Share of Voice, Brand Visibility, Mentions, Avg. Position | 4 |
| `GET /historical-trend` | Trend chart with optional competitors | 1 |
| `GET /prompt-rankings` | Paginated Prompt Rankings | 1 |
| `GET /tags-overview` | Paginated Tags Overview, one tree level per request | 1 |
| `GET /product-rankings` | Paginated Product Rankings | 1 |
| `GET /query-fan-outs` | Paginated Query Fan-Outs, or one prompt's queries | 1 |

### Element inventory

Captured live on 2026-11-11 from the published page definition and confirmed by replaying each
request.

| Order | Section id | Semrush title | Element UUID | Type |
|---|---|---|---|---|
| 1 | `shareOfVoice` | Share of Voice | `f4c68432-22f1-4ecf-af36-ae37b2f813fc` | simpleNumeric |
| 2 | `brandVisibility` | Brand Visibility | `18645671-8872-4c87-a76d-4ba9835024d9` | simpleNumeric |
| 3 | `mentions` | Mentions | `a7b4412f-1880-4471-b619-757cebcb6bf7` | simpleNumeric (two values) |
| 4 | `avgPosition` | Avg. Position | `4dd313f8-c927-42cd-9191-7547684b080e` | simpleNumeric |
| 5 | `historicalTrend` | Historical Trend | `82793840-f082-416e-98c6-0c502640d66e` | line + notes |
| 6 | `promptRankings` | Prompt Rankings | `e8e64ee7-31a5-4256-8bab-2848af74d706` | table |
| 7 | `tagsOverview` | Tags Overview | `52a3e217-9ea4-4415-b411-2bb3fc66ffec` | table (hierarchical) |
| 8 | `productRankings` | Product Rankings | `a65f50f4-c30f-44ae-9a52-6c67f87f1c65` | table |
| 9 | `queryFanOuts` | Query Fan-Outs | `5c46b2c6-cedd-48de-94ee-e779f1324e4d` | table (hierarchical) |

Titles and descriptions are frozen verbatim in `src/support/elements/definitions/ai-rankings.js`
and pinned by unit tests. The Query Fan-Outs description has no final period in Semrush and is
kept that way.

#### Filter applicability

Determined by live probes (✓ = sent and honoured; ✗ = not sent).

| Section | brand | model | tags | product | dates |
|---|---|---|---|---|---|
| KPIs, Historical Trend | ✓ | ✓ | ✓ | ✓ | ✓ |
| Mentions → "Total Responses" | ✗ | ✓ | ✓ | ✗ | ✓ |
| Prompt / Tags / Product tables | ✓ | ✓ | ✓ | ✗ | ✓ |
| Query Fan-Outs | ✗ | ✗ | ✓ | ✗ | ✓ (+ `prompt`) |

Query Fan-Outs is project-wide: Semrush shows the Perplexity fan-outs regardless of the selected
brand and model.

### Request contract

All routes accept the Sentiment Analysis scope parameters:

| Parameter | Meaning | Default |
|---|---|---|
| `projectId` / `project_id` | Brand's Semrush project (market) | Auto when the brand has exactly one |
| `brand` / `brands` | CSV of brand names | The SpaceCat brand name, where the section applies brands |
| `model` / `models` | CSV of model values | `search-gpt` |
| `tagPath` / `tagPaths` | CSV of `__`-delimited tag paths | none |
| `product` / `products` | CSV of product names | none |
| `startDate`, `endDate` | ISO dates | Last 30 days, including today |
| `comparisonStartDate`, `comparisonEndDate` | ISO dates | The preceding window of equal length |

When the brand has several projects and none is selected, `/filters` returns 200 with
`needsProjectSelection: true` and the project choices; every other route returns 400
`projectIdRequired`. All validation runs before any Element call.

Route-specific parameters:

| Route | Parameter | Rules |
|---|---|---|
| `/filters` | `filter` | `brands` or `products`; returns only that catalog |
| `/filters` | `search`, `limit`, `offset` | `search` ≤ 200 chars; `limit` 1–100 (default 25). Ignored without `filter`, because only the brand and product catalogs are searched |
| `/historical-trend` | `granularity` | `day`, `week` or `month`; `day` limited to 366 days |
| `/historical-trend` | `competitors` | CSV, at most 5 (400 `tooManyCompetitors`), merged after `brands` |
| tables | `limit`, `offset` | `limit` 1–100 (default 10); `offset` < 1000 (400 `invalidOffset`) |
| tables | `sortBy`, `sortDirection` | `sortBy` from the allowlist below; `asc` or `desc` (default `desc`) |
| `/tags-overview` | `parentTag` | Pages that tag's direct children (400 `invalidParentTag`) |
| `/query-fan-outs` | `prompt` | 1–2000 code points, not blank, no control characters except tab/CR/LF (400 `invalidPrompt`) |

`/dashboard` picks the trend granularity from the window length (day up to 122 days, week up to
730, month beyond) and returns the first 10 rows of each table in the Semrush default sort.
`/dashboard` and `/kpis` ignore `granularity` and `competitors`; use `/historical-trend` for them.

Single-section routes reject a filter their section ignores with 400 `unsupportedFilter`
(`products` on the three tables; `brands`, `models` and `products` on Query Fan-Outs). Only
`/dashboard` accepts every filter and reports per section what it ignored. Repeated scalar
parameters return 400.

### Sort allowlists

`sortBy` values are the camelCase response keys.

| Table | Allowed `sortBy` | Default |
|---|---|---|
| Product Rankings | `mentions`, `avgPosition`, `shareOfVoice`, `visibility`, `prompts`, each with `Comparison` and `Delta` variants | `mentions desc` |
| Prompt Rankings | `prompt`, `model`, `topicIntent`, `daysWithMention`(`Comparison`), `responses`(`Comparison`), `visibility`(`Comparison`), `avgPosition`(`Comparison`, `Delta`), `topic`, `topicVolume`, `topProduct`, `tags` | none (Semrush server order) |
| Tags Overview | `tag` and the Product Rankings metric keys | `mentions desc` |
| Query Fan-Outs | `promptQuery`, `fanouts` | `fanouts desc` |

`sortDirection` without `sortBy` applies to the default column; on Prompt Rankings, which has
none, it returns 400.

### Vendor request grammar

Requests follow the existing public Elements builder, as for Sentiment Analysis. The Semrush UI
itself uses this body (verified 200):

```json
{
  "comparison_data_formatting": "join",
  "project_id": "<project>",
  "filters": {
    "typed_simple": { "project_id": { "type": "string", "val": "<project>" } },
    "advanced": {
      "op": "and",
      "filters": [
        { "op": "or", "filters": [{ "op": "eq", "col": "CBF_brand", "val": "Lovesac" }] },
        { "op": "eq", "col": "CBF_model", "val": "search-gpt" },
        { "op": "gte", "col": "CBF_date__start", "val": "2026-10-13" },
        { "op": "lte", "col": "CBF_date__end", "val": "2026-11-11" },
        { "op": "gte", "col": "CBF_date__start_comparison", "val": "2026-09-13" },
        { "op": "lte", "col": "CBF_date__end_comparison", "val": "2026-10-12" }
      ]
    }
  }
}
```

- `comparison_data_formatting`: `union` for the KPIs and the trend (`join` returns 422 on the
  trend); `join` for every table (`union` changes the row shape).
- Tables accept `pagination: {limit, offset, sort_columns}`; the trend accepts
  `auto_bucketing: "week" | "month"`.
- Query Fan-Outs accepts `{op: "eq", col: "prompt", val}` and then returns that prompt's
  complete query list.

### Vendor findings

Checked against the live dashboard (Lovesac, ChatGPT, last 30 days) on 2026-11-11.

1. **Header date format.** Current and comparison sub-headers render as
   `October 13 – November 11, 2026` and `September 13 – October 12, 2026`: full month name, an
   ASCII space, an en dash (U+2013) and an ASCII space. Same-month ranges collapse
   (`November 1 – 11, 2026`); cross-year ranges repeat the year
   (`December 13, 2025 – January 11, 2026`). The delta sub-header is `Delta`. SpaceCat builds the
   string by hand rather than through Node's ICU, which may emit thin spaces; a unit test pins it.
2. **Prompt Rankings order.** Without `sort_columns` the server order is stable: two runs of
   pages at offsets 0 and 10 matched with no overlap, and two unpaged runs returned 1,340 rows in
   identical order. SpaceCat therefore sends no sort by default. Paged calls took up to 8.3 s.
3. **Model column.** The raw `model` value is already a display name (`Chat GPT`). The UI shows
   it as an icon whose tooltip comes from the column's label map (`Copilot` → `MS Copilot`,
   `Google AI Overview` → `AI Overview`, …). SpaceCat returns the mapped label, falling back to
   the raw value.
4. **Trend previous period.** Previous-period points keep their own dates
   (2026-09-13…2026-10-12); they are not shifted onto the current axis. Each point has
   `period: current | previous` and `legend` is the brand name; the UI adds any "previous" label.
5. **`last_30_days` includes today.**
6. **Product Rankings Mentions comparison.** The page definition marks the comparison
   sub-column hidden, but the rendered page shows it (Mentions current, comparison and Delta) and
   no browser-side override was found. SpaceCat follows the rendered dashboard (`visible: true`).

### Field mapping (C′ naming)

Keys are camelCase forms of the Semrush display labels. A metric's comparison and delta values use
`Comparison` and `Delta` suffixes (`mentions`, `mentionsComparison`, `mentionsDelta`). Each table
also returns `columns`:

```json
{
  "key": "mentions",
  "label": "Mentions",
  "description": "Total responses with mentions over the selected period",
  "format": { "type": "number", "decimals": null },
  "visible": true,
  "sortable": true,
  "placeholder": "-",
  "subColumns": [
    { "key": "mentions", "role": "current", "label": "October 13 – November 11, 2026", "visible": true, "sortable": true, "format": { "type": "number", "decimals": null } },
    { "key": "mentionsComparison", "role": "comparison", "label": "September 13 – October 12, 2026", "visible": false, "sortable": true, "format": { "type": "number", "decimals": null } },
    { "key": "mentionsDelta", "role": "delta", "label": "Delta", "visible": true, "sortable": true, "format": { "type": "number", "decimals": null } }
  ]
}
```

`label` is the Semrush column title, `description` its tooltip, `visible` its default
visibility. Every value present in Semrush is returned regardless of visibility; `visible` only
tells a consumer what the Semrush user sees by default.

| Table | Columns (Semrush label) |
|---|---|
| Product Rankings | Product, Mentions, Avg. Position, Share of Voice, Visibility, Prompts |
| Prompt Rankings | Prompt, Model, Topic intent, Days with mention, Responses, Visibility, Avg. Position, Topic, Topic Volume, Top Product, Tags |
| Tags Overview | Tag, Mentions, Share of Voice, Prompts, Visibility, Avg. Position |
| Query Fan-Outs | Prompt / Query, Queries / Fanouts |

Prompt Rankings `tags` is an array of `{path, family, value}` parsed from the `__`-delimited
paths. Semrush also joins a Query Fan-Outs drill-down row as `<prompt>__<query>`, so a prompt
that itself contains `__` cannot be told apart from a drill-down row and is left out of the prompt
list. This is a limitation of the Semrush encoding, not of SpaceCat.

### Date and chart behavior

- Every section repeats `window: {current, comparison}` with ISO dates.
- Trend points are `{date, shareOfVoice, visibility, mentions, avgPosition}`, grouped into series
  by `brand` and `period`; previous-period series keep their own dates (finding 4). A series'
  `color` is `null` when Semrush sends none.
- The trend returns at most 24 series. The cap keeps whole brands: a brand's current and previous
  series are both kept or both dropped, so no brand loses its comparison line.
- The trend's `metrics` array lists the four chart metrics with label, format, `reversedAxis`
  (true for Avg. Position) and `default` (Share of Voice). `legend` carries the Semrush legend
  settings. `notes` lists `{date, title, description, externalLink, icon}` annotations.

### Response contract

Every route returns `{scope, ...}`, where `scope` has the resolved organization, brand,
project, markets, filters and windows. On Query Fan-Outs, which applies only dates and tags,
the scope's `brands`, `models` and `products` are empty.

**Section envelope** (every section):
`{id, title, description, window, appliedFilters, ignoredFilters, …}`. `appliedFilters` maps
each honoured dimension to its values; `ignoredFilters` lists supplied dimensions the section did
not apply.

**KPIs.** `metrics: [{key, label, current, comparison, delta, format, inverseTrend,
comparisonLabel, comparisonVisible}]`. Mentions has two metrics: `mentions` and
`totalResponses`; `totalResponses` carries its own `appliedFilters`/`ignoredFilters` because
Semrush does not apply brand or product to it. Avg. Position has `inverseTrend: true`.
`comparisonLabel` is the Semrush comparison caption (`Prev. Period`, or `Start Count` on Avg.
Position) and `comparisonVisible` whether Semrush shows it.

**Tables.** `columns`, `defaultSort`, `sort` (the sort applied, `null` when none),
`pageSizes` (the Semrush options), `defaultPageSize` (10), `maxResults` (1000), `rows`, and
`page: {limit, offset, hasMore, nextOffset?, total?}`. `total` is present only where the whole
set was fetched (Tags Overview, Query Fan-Outs).

- **Tags Overview.** Rows add `label` (last segment), `path[]`, `parentTag`, `depth` and
  `childCount`. Without `parentTag` the route pages the roots, as the Semrush UI does; with it,
  that tag's direct children. The response echoes `parentTag`.
- **Query Fan-Outs.** Without `prompt`, rows are the parent prompts and `fanouts` is the number of
  distinct queries, read from the parent row's own `fanouts` value (child rows are not counted).
  The response adds `truncated` (see Response bounds); it is always `false` with `prompt`. With `prompt`, the response adds `prompt: {promptQuery, fanouts}` and rows are
  `{promptQuery, prompt, query, fanouts}`, where `fanouts` is the days the query was used.

**`/dashboard`.** `{scope, window, sections[9], partial, errors[]}`. A failed section is `null`
with `{sectionId, code}` in `errors`. When every section fails, the route answers like a
single-section route: if all sections failed the same way (for example all 404 or all 429), it
returns that error; otherwise it returns 502 `elementsUpstreamError`. A section skipped because
the budget ran out counts as a timeout, so when every section times out (including the skipped
ones) the route returns 504 `upstreamTimeout`; the service logs a skipped section apart from one
whose call timed out. The 26 s budget starts when
the handler starts, so time spent on validation and brand resolution counts against it.

**`/kpis`.** `{scope, window, sections[4]}`.

### Response bounds

- Table pages hold at most 100 rows; offsets stop at the Semrush `maxResult` of 1000.
- Tags Overview fetches the whole table under a 2 MiB and 5,000-row cap; beyond it the route fails
  with 502 `tagTreeUnavailable`.
- Query Fan-Outs fetches unpaginated under a 10 MiB cap (about 7 MB live). Semrush stops the
  unpaginated result at 50,000 rows, and its own UI then shows the capped list without a notice.
  Measured in the browser through the UI's own Element call (same Element, unpaged,
  `comparison_data_formatting` join) for a large brand (Lovesac):
  - 30 days: exactly 50,000 rows in 6.3 s: 1,340 parent rows (`prompt_query` without `__`) and
    48,660 child rows (`parent__query`). Parents are sorted by `fanouts` descending and
    interleaved with their children: the first child is at index 1,171 and the last parent at
    index 14,584. The parents' `fanouts` sum to 81,773, so about 33,000 child rows were cut, but
    every parent row and its `fanouts` value is present and correct.
  - 14 days: 47,354 rows (1,340 parents) in 5.5 s. 7 days: 27,021 rows (1,340 parents) in 4.3 s.
  - Paging does not help: `limit`/`offset` with `sort_columns ['fanouts desc']` mixes parents and
    children. No filter returns parents only (`ncontains`, `notcontains`, `nlike` and `is_null`
    are a 400; `not_contains` on `prompt_query` with `__` is ignored).

  So the prompt list (without `prompt`) matches the UI: at 50,000 rows or more it is built from
  the capped rows and returns 200 with `truncated: true` (otherwise `false`). Each prompt's
  `fanouts` comes from its own row, so the counts stay exact even though child rows are missing.
  The remaining risk is that a parent with very few fanouts (for example 1) sorts among the
  children at the tail and is cut, so `page.total` can be low; `truncated: true` signals this.
  The `prompt` drill-down still fails closed with 502 `fanOutListUnavailable` at the cap, because
  the prompt's query list may be incomplete. Semrush does not document whether the cap applies
  before or after the `prompt` filter; if it applies after it, the drill-down rarely reaches it.
- `/filters` brand and product catalogs are searched and paginated locally (limit ≤ 100).

### Authorization

Same as Sentiment Analysis and Competitor Performance: UUID validation, `AccessControlUtil`
organization access, brand resolution within the organization, Serenity activation, a brand
sub-workspace distinct from the parent workspace, and project validation against the brand's
`BrandSemrushProject` rows.

Required capability is `brand:read`. FACS capability is `llmo/can_view`. The routes add no new
path parameters; `spaceCatId` and `brandId` are already classified.

### Performance and errors

- Per-call timeout is 12 s; Prompt Rankings and the Query Fan-Outs `prompt` drill-down get 20 s;
  the Query Fan-Outs prompt list gets 25 s. Retries are zero. The prompt list had 20 s, and a
  14-day window of a large project timed out at 20.8 s against prod while Semrush was still
  answering, so it was raised to 25 s.
- `/dashboard` has a 26 s budget (inside API Gateway's 29 s), runs at most five calls at once and
  starts the two slow Elements first. Each call gets the lesser of its timeout and the time left;
  a section that would start with under 1 s left fails as `upstreamTimeout` without a call (logged
  as skipped, not as a timed-out call). The single Query Fan-Outs route uses the same 26 s route
  budget (`AI_RANKINGS_ROUTE_BUDGET_MS`) from handler start for both the prompt list and the
  `prompt` drill-down, so each call (25 s or 20 s) is reduced to the time left and fails with 504
  `upstreamTimeout` without a call when under 1 s is left.
- A prompt list capped by Semrush (`truncated: true`) is logged at info, on the single route and
  as a dashboard section, with the request ids, the route, the window dates and the prompt count;
  never prompts or tags.
- Error mapping (single-section routes): 504 `upstreamTimeout`; 429 `upstreamRateLimited`;
  502 `responseTooLarge`, `tagTreeUnavailable`, `fanOutListUnavailable` (the Query Fan-Outs
  `prompt` drill-down only), `malformedUpstreamResponse` or `elementsUpstreamError`. The `responseTooLarge` message carries the hint "Narrow the request
  with a shorter date range or tagPaths." Detailed upstream errors stay in logs.
- On `/dashboard` the same codes appear per section in `errors`, except `fanOutListUnavailable`:
  the dashboard fetches only the prompt list, which returns a capped section with
  `truncated: true` instead of failing.

## Alternatives considered

| Option | Why not |
|---|---|
| Return Semrush labels as JSON keys | Unstable, contain spaces and dots, and change with date ranges. |
| Snake-case Semrush column keys | Leaks vendor internals (`responses_with_mentions`) and loses the display labels. |
| One route per KPI | Four calls for a single tile row; `/kpis` and `/dashboard` cover it. |
| Silently ignore unsupported filters on table routes | An agent would misreport filtered data. |

### Decision rationale

The C′ contract keeps stable keys while carrying every Semrush label, so MCP output can name
columns exactly as Semrush does.

## Success criteria

### Functional requirements

- Every section title, description and column label matches the page definition.
- Header sub-labels match the Semrush date format, including same-month and cross-year ranges.
- Filters reported in `appliedFilters`/`ignoredFilters` match what was sent.

### Non-functional requirements

- No route exceeds API Gateway's 29 s limit.
- No raw Element payload or Semrush credential reaches the client.

### Validation plan

- Unit tests for definitions, service and controller (100% line coverage of new code).
- Fixtures replayed from the 2026-11-11 captures.
- Integration tests against the Semrush vendor mock.

## Dependencies

### External dependencies

- Semrush Enterprise Elements API and the nine Element UUIDs above.

### Internal dependencies

- Elements transport, Sentiment Analysis filter Elements and scope resolution.
- ABV MCP recipe (follow-up).

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| Semrush changes labels or descriptions | Strings are frozen in one module and pinned by tests. |
| Prompt Rankings slows further | 20 s timeout; `/dashboard` degrades to `partial`. |
| Tag tree grows past the cap | Explicit 502 `tagTreeUnavailable` instead of a truncated tree. |
| Query Fan-Outs reaches Semrush's 50,000-row cap | The prompt list is built from the capped rows, as in the Semrush UI, with exact per-prompt `fanouts` and `truncated: true`; a low-fanouts prompt can be missing. The `prompt` drill-down fails with 502 `fanOutListUnavailable`. |
| SpaceCat brand name differs from the Semrush brand | Callers can pass `brands` explicitly; `/filters` lists Semrush brands. |

## Open questions

- Should the MCP recipe show hidden columns by default, or only those with `visible: true`?

## Deviations from the Semrush UI

- Query Fan-Outs with `prompt` returns the prompt's complete query list, paged with `total`.
  When the project reaches Semrush's 50,000-row cap, the UI shows a truncated list while SpaceCat
  returns 502 `fanOutListUnavailable` for the drill-down. The prompt list matches the UI's capped
  list and adds `truncated: true`, which the UI does not show.
- Tables add `sort`, `defaultPageSize` and `maxResults` metadata.
- `/filters` also returns the product catalog.
- Product Rankings Mentions comparison is visible, as on the rendered dashboard, overriding the
  page definition's `comparisonVisible: false`.
- The trend's comparison-date mapping is unused by Semrush (`nonexistent.date`), yet the
  Element returns previous-period lines; SpaceCat returns them.
- Without `brands`, sections default to the SpaceCat brand name.

## References

- [Sentiment Analysis dashboard spec](sentiment-analysis-dashboard.md)
- [Competitor Performance dashboard spec](competitor-performance-dashboard.md)
- `src/support/elements/definitions/ai-rankings.js`, `src/support/elements/ai-rankings-service.js`
- OpenAPI: `docs/openapi/serenity-api.yaml` (`/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/ai-rankings/*`)

## Revision history

| Date | Change |
|---|---|
| 2026-11-11 | Initial draft. |
