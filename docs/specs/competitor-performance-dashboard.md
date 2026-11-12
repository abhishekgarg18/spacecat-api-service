# Semrush Competitor Performance dashboard

| Field | Value |
|-------|-------|
| **Status** | Draft |
| **Author** | Char |
| **Created** | 2026-11-06 |
| **Updated** | 2026-11-07 (tag tree and totals) |
| **Decided** | — |
| **Approvers** | API and ABV MCP owners |
| **Jira** | [LLMO-9023](https://jira.corp.adobe.com/browse/LLMO-9023) |

## Summary

Add curated SpaceCat APIs for the Semrush Enterprise **Competitor Performance** dashboard
(Prompt Tracking > Market Analysis). Adobe Brand Visibility MCP will call these APIs through a
recipe with thin proxies, as it does for Sentiment Analysis
([sentiment-analysis-dashboard.md](sentiment-analysis-dashboard.md)). The MCP does not receive
Semrush credentials or raw Element access.

## Problem statement

### Current state

The Semrush dashboard has seven visible widgets. Four of them have view switchers that load a
different Element per view, so the page uses 15 data Elements and 4 filter Elements. Large
tables are loaded as full browser datasets. For the reference scope (Comsol, ChatGPT, last 30
days):

- Competitor Brand Rankings has 1,115 rows (283 KB).
- Each Top 5 Brands by Prompt view has 702 rows (up to 471 KB).
- Benchmarks Performance by Tag has 210 rows (398 KB).
- The raw brand filter catalog is 1.6 MB.

SpaceCat already owns the Semrush Elements transport, promise-token exchange, S2S access,
brand sub-workspace resolution, project ownership checks, timeout policy, and safe error
mapping. The Sentiment Analysis routes established the curated-dashboard pattern.

### Desired state

SpaceCat exposes eight dashboard-specific read routes. The compact dashboard includes every
widget in its default view. The drill-down routes cover every other view, page the large
tables with an exact `total`, and show the tag tables as trees, as the Semrush UI does.

### Gap analysis

- No curated Competitor Performance routes exist.
- The raw responses exceed the MCP result budget.
- The concept and tag widgets are pivot tables with hashed column names (`k_<md5>`).
- The Top 5 tables use 15 positional columns per row (`top_1_brand` … `top_5_brand_<metric>`).
- The raw brand filter catalog is too large to return.

### Relation to existing routes

The existing `brand-presence/competitor-summary` and `market-tracking-trends` routes use other
Elements (`TRENDS_MV`, `MARKET_CITATIONS_TREND`) and serve the LLMO UI aggregates. They stay
unchanged. The new family is the Semrush-dashboard parity surface.

## Goals and non-goals

### Goals

- Reproduce all seven widgets and every widget view.
- Support model, tag, date, and comparison controls, and the brand control of Historical >
  Sentiment.
- Page every large table with an exact `total`, and show the tag tables as trees.
- Preserve successful blocks when independent dashboard blocks fail.
- Keep Semrush credentials, Element UUIDs, filter grammar, and sort mappings in SpaceCat.
- Keep the compact MCP result below 50 KB.

### Non-goals

- A generic Elements proxy.
- Direct Semrush access from the MCP repository.
- Arbitrary Element UUIDs, filter abstract syntax trees, or sort columns.
- Pixel-level reproduction of the Semrush UI.
- Filtering by domain type (main, benchmark, other). Semrush ignores this filter (see "Vendor
  findings").
- Changes to the existing competitor routes.

## Proposed solution

### Architecture

```text
ABV MCP recipe
  -> thin ABV split-form handler
  -> authenticated SpaceCat GET route
  -> AccessControlUtil and FACS checks
  -> brand sub-workspace and project resolution
  -> server-owned Element request builder
  -> existing Elements transport
  -> Semrush Elements API
```

### Public routes

All routes use:

`/v2/orgs/:spaceCatId/brands/:brandId/serenity/competitor-performance`

| Route | Purpose | Element calls |
|---|---|---|
| `GET /filters` | Markets, models, tags, dates, and bounded brand choices | Filter Elements |
| `GET /dashboard` | Compact result with every widget in its default view | 8 |
| `GET /historical` | Historical chart, one view per request | 1 |
| `GET /brand-rankings` | Paginated Competitor Brand Rankings, one view per request | 1 |
| `GET /concept-mentions` | Full Benchmarks Mentions by Concept matrix | 1 |
| `GET /tag-performance` | Paginated Benchmarks Performance by Tag rows | 1 |
| `GET /top-brands-by-prompt` | Paginated Top 5 Brands by Prompt rows, one metric per request | 1 |
| `GET /top-brands-by-tag` | Paginated Top 5 Brands by Tag rows, one metric per request | 1 |

The Competitor Performance Chart has no route of its own. Both of its views have one point per
main or benchmark domain (5 points for the reference scope), so the dashboard always includes
them. This follows the Sentiment decision to defer chart routes that fit in the dashboard.

### Element inventory

Captured live on 2026-11-06 from page `793bed56-a35b-4073-aca4-b72d7d212f23` and confirmed
with "Get API Request".

#### Filter Elements

These Elements are shared with the Sentiment Analysis page and already have constants in
`src/support/elements/element-ids.js`.

| Filter | Element UUID | Existing constant |
|---|---|---|
| Brand (single select, Historical > Sentiment only) | `b7db694c-be9a-4f6e-a6a8-e32ef5f38b2e` | `SENTIMENT_ANALYSIS_BRAND_FILTER` |
| Tags | `9ac64203-5e9b-4dea-9895-587a0dcd800e` | `SENTIMENT_ANALYSIS_TAGS_FILTER` |
| Model | `810aed33-3521-4a76-a1de-b64f800ab894` | `SENTIMENT_ANALYSIS_MODEL_FILTER` |
| Date and comparison | `31bf2ad6-8af8-4558-ae62-aea34c252109` | `SENTIMENT_ANALYSIS_DATES_FILTER` |

#### Data Elements

All 15 are new. They get `COMPETITOR_PERFORMANCE_*` constants.

| Widget | View | Element UUID | Shape |
|---|---|---|---|
| Historical | Rankings | `1f992fe3-b947-4419-adc6-33187c1bb2b5` | `lines` + `notes` |
| Historical | Sources | `04dbf22f-4ab0-46c1-b7d7-72e50d806758` | `lines` + `notes` |
| Historical | Sentiment | `afa17d68-7b57-4792-83a2-902012f775e1` | `areas` + `notes` |
| Competitor Brand Rankings | Date range | `32f3102a-afbe-49c9-a666-998c0289fb44` | table |
| Competitor Brand Rankings | Start/End | `e4abf09b-c2df-4553-aec3-9158613c5a67` | table + `userVariables` |
| Benchmarks Mentions by Concept | — | `200bf3dc-fb69-4d19-8a28-77189914c706` | pivot table |
| Competitor Performance Chart | SoV Changes | `d91e4169-959e-4fbb-9090-a3295da2ec0d` | scatter |
| Competitor Performance Chart | Share of Voice | `7783a759-c28f-44da-9d6c-0f1250c8d5c6` | scatter |
| Benchmarks Performance by Tag | — | `007dbce1-2a04-4b81-b306-713e97655eec` | pivot table |
| Top 5 Brands by Prompt | Visibility | `b9bdcf16-ac09-4c86-8fa3-79437532e688` | table |
| Top 5 Brands by Prompt | Share of Voice | `33a5fcaf-db55-42e3-932d-e9ed343da593` | table |
| Top 5 Brands by Prompt | Mentions | `a8c1da8c-6f8e-45b2-b6e1-01d9e8db555b` | table |
| Top 5 Brands by Tag | Visibility | `9c174db9-b7ea-4cad-9bbc-2dd414a416b9` | table |
| Top 5 Brands by Tag | Share of Voice | `e61523cf-edb3-4f3a-883d-56448efe2708` | table |
| Top 5 Brands by Tag | Mentions | `38646ad2-6718-4924-8e8b-502247271f5f` | table |

The container Elements on the page (`5add321a…`, `2996fe4f…`, `bbbae314…`, `e37b3d4a…`,
`f0617f34…`) are UI wrappers. SpaceCat never calls them.

Element UUIDs remain fixed server constants.

#### Measurements

Comsol, ChatGPT, last 30 days, unpaginated, measured from the Semrush page session.

| Element | Rows | Bytes | Latency |
|---|---|---|---|
| Historical Rankings | 180 points, 6 brands | 40 KB | 2.3 s |
| Historical Sources | 224 points | 40 KB | 2.2 s |
| Historical Sentiment | 90 points | 9.5 KB | 2.0 s |
| Brand Rankings, date range | 1,115 (1 main, 5 benchmark, 1,109 other) | 283 KB | 2.1 s |
| Brand Rankings, start/end | 393 | 188 KB | 2.2 s |
| Concept Mentions | 6 brands × 35–37 concepts | 14 KB | 5.3–5.6 s |
| Each scatter | 5 points | 0.5 KB | about 2.5 s |
| Tag Performance | 210 | 398 KB | 3.5 s; paged calls took 3.3 s and 8.9 s |
| Each Top 5 by Prompt view | 702 | 424–471 KB | about 2.5 s; a 10-row page took 4.7 s |
| Each Top 5 by Tag view | 212 | 93–112 KB | about 2.0 s |

### Request contract

Shared optional query fields, with the same validation as Sentiment Analysis:

- `projectId` (alias `project_id`);
- `models` (alias `model`);
- `tagPaths` and repeated `tagPath`;
- `startDate` and `endDate`;
- `comparisonStartDate` and `comparisonEndDate`.

Defaults: the last 30 days, the preceding equal-length comparison window, and
`DEFAULT_ELEMENT_MODEL` (`search-gpt`).

Route-specific fields:

| Route | Field | Values |
|---|---|---|
| `/filters` | `filter` | absent or `brands` |
| `/filters` | `search` | max 200 characters |
| `/filters` | `limit`, `offset` | brand page |
| `/historical` | `view` | `rankings` (default), `sources`, `sentiment` |
| `/historical` | `granularity` | `day`, `week`, `month`; default chosen from the span |
| `/historical` | `brand` | one Semrush brand name; accepted only with `view=sentiment` |
| `/brand-rankings` | `view` | `date-range` (default), `start-end` |
| `/top-brands-by-prompt`, `/top-brands-by-tag` | `metric` | `visibility` (default), `sov`, `mentions` |
| List routes | `limit` | default 25, maximum 100 |
| List routes | `offset` | default 0 |
| List routes | `sortBy`, `sortDirection` | route allowlist; `asc` or `desc` |
| `/tag-performance`, `/top-brands-by-tag` | `parentTag` | raw tag path, 1–500 characters; returns its children (absent: the root tags) |

`brand` on any other view, an unknown `view`, `metric`, or `granularity`, or `day` for a span
over 366 days returns 400 before transport. An empty or over-long `parentTag`, a repeated one,
or one with C0 or C1 control characters returns 400 `invalidParentTag`. The length counts
code points, as OpenAPI `maxLength` does. An unknown or leaf `parentTag` is not an error: it
returns an empty page with `total: 0`.

#### Top Brands by Prompt filters and project selection

`/top-brands-by-prompt` additionally accepts the Topics filters `intent`,
`category`, `type`, `origin`, `source`, and `tag`. Intent is a raw value such as
`informational`; the other filters use fully-qualified tag paths such as
`type__branded` or `category__Furniture__Sofas`. Repeat `category` to select
multiple categories (OR); do not split category names on commas. Dedicated
filter groups are ANDed with model, project, legacy tag, and date filters.
`category=all` adds no category restriction; in a repeated selection, `all`
is ignored and the explicit categories still apply.

`platform` aliases `model`/`models` and accepts comma-separated model names.
`start_date` and `end_date` alias `startDate` and `endDate`; the effective dates
must form a valid, ordered pair. `model`/`models` and camelCase
dates take precedence. These additions apply only to `/top-brands-by-prompt`;
topic and prompt-text filtering remain unsupported.

Select exactly one owned Semrush project with `projectId` or `project_id`.
Comma-separated or repeated project values return HTTP 400 before any Elements
request. Repeated parameters are rejected even when a value is blank
(for example, `projectId=&projectId=<uuid>`):

```json
{
  "error": "singleProjectRequired",
  "message": "Only one projectId is supported. Send a single owned Semrush project UUID, not a list."
}
```

When the brand has multiple markets and neither project parameter is supplied,
HTTP 400 `projectIdRequired` includes the available `markets` and a hint to send
one `projectId`. A single-market brand continues to select its project automatically.

#### Sort allowlists

SpaceCat maps public sort enums to fixed vendor columns and appends deterministic
tie-breakers. Semrush accepts `sort_columns` only as strings such as `"sov desc"`.

| Route | `sortBy` → vendor column | Default order |
|---|---|---|
| brand-rankings, date range | `shareOfVoice`→`sov`, `visibility`, `mentions`, `position`, `responsesWithMentions`→`responses_with_mentions`, `brand` | `order asc, sov desc, brand asc, domain asc` |
| brand-rankings, start/end | `shareOfVoice`→`sov_end`, `shareOfVoiceChange`→`sov_diff`, `visibility`→`visibility_end`, `visibilityChange`→`visibility_diff`, `mentions`→`mentions_end`, `mentionsChange`→`mentions_diff`, `position`→`position_end`, `positionChange`→`position_diff`, `products`→`products_end`, `productsChange`→`products_diff`, `brand` | `order asc, sov_end desc, brand asc, domain asc` |
| tag-performance | `prompts`, `tag` | first appearance within the sibling set (Semrush UI order) |
| top-brands-by-prompt | `prompt` | `prompt desc` |
| top-brands-by-tag | `tag` | first appearance within the sibling set (Semrush UI order) |

Every table is now served from a full fetch and sorted in memory (see "Performance and
errors"). Without `sortBy`, Brand Rankings applies its full default order including the
`brand asc, domain asc` tie-breakers, so full ties do not depend on the vendor order (which is
not confirmed to be stable). Top 5 by Prompt applies `prompt desc` with a stable sort. The
tag routes order each sibling set by the first appearance of its subtree in the vendor's flat
order. `sortBy` re-sorts only within the sibling set, with a stable sort.

The Top 5 defaults match the Semrush UI. Verified live on the Comsol project, the UI sends no
`sort_columns` for any of the six Top 5 Elements: the server orders tags ascending and prompts
descending (byte order), and the UI does not re-sort. SpaceCat sends these defaults
explicitly so pages stay stable. Brands within a row stay ranked by the selected `metric`.

The Brand Rankings defaults also match Semrush. With no `sort_columns`, the Element returns rows
by `order` (1 = main, 2 = benchmark, 3 = other domain), then by share of voice descending within
each group (verified live on the Comsol project). The earlier `brand asc` tie-break listed the
competitors alphabetically. Because `order` is a group, not a rank, SpaceCat does not return it:
`rank` is the row's position in the returned order, and `sortBy=rank` is not offered.

### Vendor request grammar

- Set top-level `project_id` and `filters.simple.project_id`. Sending `filters.typed_simple` instead
  returns 422 `request could not be processed` (found during the live checks).
- Use `comparison_data_formatting: "join"` for every data Element.
- Build `filters.advanced` as an `and` of `CBF_model`, `CBF_tags`, `CBF_date__start`,
  `CBF_date__end`, `CBF_date__start_comparison`, and `CBF_date__end_comparison`.
- Build one `or` group per multi-select field.
- Never send `{op: "and", filters: []}` because Semrush returns 422.
- Add `CBF_brand` only for Historical > Sentiment.
- Send `auto_bucketing` (`date`, `week`, or `month`) only for the three Historical Elements.
- Send `pagination: {limit, offset, sort_columns}` for every paginated table request.
  `sort_columns` must be strings (`["sov desc", "brand asc"]`). The object form returns 422.
- Send no `pagination` for the Historical, scatter, and Concept Mentions Elements.

### Vendor findings

- **Bucketing.** The three Historical Elements honour `auto_bucketing`. Weeks start on Sunday.
  SpaceCat does not aggregate locally, unlike Sentiment Over Time.
- **Historical > Sentiment brand.** Without `CBF_brand`, the Element returns the project's main
  brand.
- **Domain type.** An advanced `domain_type` filter is silently ignored. The scatter Elements
  already return only main and benchmark domains. The tables return all domains with a
  `domain_type` column (`main`, `benchmark`, `other`).
- **Shared domains.** Two brands can share a domain (Siemens and Siemens Simcenter both use
  `siemens.com`). The tables return one row per brand. The scatter Elements return one point per
  domain, with the share of voice averaged and the response count summed.
- **Evaluated window.** Start/End returns `blocks.userVariables[0].closest_start_date` and
  `closest_end_date`. Both were `null` in testing. SpaceCat applies the Sentiment `window` rule
  from LLMO-8524.
- **Units.** In the date-range rankings, `visibility` is a fraction (0.88). In the start/end
  rankings, `visibility_start`, `visibility_end`, and `visibility_diff` are whole percentages
  (88). SpaceCat returns the values unchanged and documents the unit per field.
- **Pivots.** The concept and tag Elements use hashed `k_<md5>` columns. `config.data` describes
  each column as `{index, type: "pivot_column", isTotal, value: [label, [aggregation, metric]]}`.
  - Concept Mentions: one column per concept, aggregation `sum mentions`, plus a `mentions`
    total column per brand row. No column has `isTotal: true`.
  - Tag Performance: five columns per brand: `sum mentions`, `max num_prompts`, `avg sov`,
    `avg visibility`, and `avg position`.
  - Product Analysis' `decodeProductAnalysisConceptColumns` is the decoding precedent.
- **Tags.** Tag values are raw hierarchical paths, for example `$abv_tags$intent`,
  `$abv_tags$intent__Commercial`, `category__AEC Industries__Acoustics`, and `type__branded`.
  SpaceCat reuses the display rules in `definitions/topics.js`.
- **Top 5 slots.** Many rows have fewer than five brands (348 of 702 prompt rows and 54 of 212
  tag rows have no fifth brand). SpaceCat drops empty slots.
- **Paged latency.** Server-paged Tag Performance requests past offset 0 are slow. Measured
  against prod on 2026-11-07 (Comsol, ChatGPT, 30 days, 210 tags): 10-row pages at offsets
  25-150 took 9.3-11.2 s, a 100-row page 11.3-12.4 s, and offset 0 took 4.1-5.7 s. One
  unpaginated request took 5.5-6.4 s for all 210 rows (400 KB). The route therefore uses a
  full fetch (see "Performance and errors").
- **Empty brand cells.** A Tag Performance brand with no data under a tag has every metric
  `null` (50 of 200 brand cells on the first live page). SpaceCat passes them through.
- **Tag tree.** Both tag tables are trees in the Semrush UI. The UI downloads the whole flat
  table (no `pagination`, no `sort_columns`), splits each tag on `__`, shows the root tags,
  and expands one level at a time in the order rows first appear. Verified live on
  2026-11-06 (Comsol, ChatGPT, 30 days): Tag Performance roots are `category`, `tag`,
  `$abv_tags$intent`, `origin`, `type`, `source`; Top 5 by Tag roots are `$abv_tags$intent`,
  `category`, `origin`, `source`, `tag`, `type`. Both routes reproduced these orders and the
  `category` children (Events, Industries, Comparison & Decision, …).
- **Missing ancestors.** With a tag filter (`tagPath=category__Events`), the vendor returns
  `category__Events` without a `category` row. The UI still shows `category` as an empty
  parent. SpaceCat adds a filler row for every missing ancestor: `prompts` and every brand
  metric `null` in Tag Performance, `brands: []` in Top 5 by Tag. Verified live: the filtered
  tree is the `category` filler, then `Events`.
- **Untagged rows.** A row whose `tag` is null or empty has no place in the tree, so both tag
  routes leave it out of every sibling set and out of `total`.
- **Verify-only items** (live, 2026-11-06).
  - Brand Rankings, date range: the UI shows Brand, Share of Voice, Brand Visibility,
    Avg. Position, and Mentions (5 of 5). "Mentions" is `responses_with_mentions` →
    `responsesWithMentions` (Comsol 15,718), not `mentions` (36,774). The route returns both.
  - Brand Rankings, start/end: the UI shows 7 of 10 columns: Brand → `brand`; Share of Voice →
    `shareOfVoice.end`; Share of Voice Change → `shareOfVoice.change`; Avg. Position →
    `position.end`; Position Change → `position.change`; Mentions →
    `responses_with_mentions_end` → `responsesWithMentions` (Comsol 629, not `mentions_end`
    1,613); Product Mentions → `products.end`.
  - Tag Performance: the UI shows Mentions, SoV, and Visibility per brand and hides Prompts and
    Position (25 of 41 columns). Mentions is the `sum mentions` pivot metric → `brands[].mentions`
    (Ansys under `category`: 7,863).
  - Top 5 tables: the UI shows Prompt or Tag plus Top-1 … Top-5 Brand and hides the five values
    (6 of 11 columns).
  - Historical: the default legend is the main brand plus benchmarks (Comsol, Ansys, Siemens,
    Dassault Systèmes, Altair, Siemens Simcenter); `series` equals it.
  - Concept matrix: the UI "Total" column is the row `mentions`. Concept headers are the raw
    label with the first letter capitalised; SpaceCat returns the raw label.

### Field mapping

| Element | Vendor field | API field |
|---|---|---|
| Historical Rankings | `legend` | series `name` (brand) |
| | `x` | point `date` (`YYYY-MM-DD`) |
| | `y__sov` | `shareOfVoice` |
| | `y__brand_visibility` | `visibility` |
| | `y__mentions` | `mentions` |
| | `y__responses_with_mention` | `responsesWithMentions` |
| Historical Sources | `legend` | series `name` (brand) |
| | `y__mentions` | `mentions` |
| | `y__prompts_with_mentions` | `promptsWithMentions` |
| | `y__visibility` | `visibility` |
| | `y__order_by` | dropped |
| Historical Sentiment | `legend` (`Positive`, `Neutral`, `Negative`) and `y` | point `positive`, `neutral`, `negative` (shares) |
| All Historical | `notes` | `notes[]`: `date`, `title`, `description`, `icon`, `externalLink` |
| Brand Rankings | `order` (domain-type group: 1 = main, 2 = benchmark, 3 = other) | not returned; `rank` is the row's 1-based position in the returned order (`offset` + index + 1) |
| | `brand`, `domain`, `domain_type` | `brand`, `domain`, `domainType` |
| | `sov`, `visibility`, `mentions`, `position`, `responses_with_mentions` | `shareOfVoice`, `visibility`, `mentions`, `position`, `responsesWithMentions` |
| Brand Rankings, start/end | `<metric>_start`, `<metric>_end`, `<metric>_diff` | `<metric>: {start, end, change}` for `shareOfVoice`, `visibility`, `mentions`, `position`, `products` |
| | `responses_with_mentions_end` | `responsesWithMentions` |
| SoV Changes scatter | `legend`, `x`, `y`, `z` | `domain`, `shareOfVoiceChange`, `shareOfVoice`, `responsesWithMentions` |
| Share of Voice scatter | `legend`, `x`, `y`, `z` | `domain`, `shareOfVoice`, `responsesWithMentions`, `products` |
| Concept Mentions | `brand_name`, `domain`, `mentions` | `brand`, `domain`, `mentions` |
| | `k_<md5>` | `concepts[]`: `{concept, mentions}` |
| Tag Performance | `tag`, `prompts` | `tag`, `label`, `prompts` |
| | `k_<md5>` | `brands[]`: `{brand, mentions, prompts, shareOfVoice, visibility, position}` |
| Top 5 tables | `prompt` or `tag` | `prompt` or `tag` and `label` |
| | `top_<n>_brand`, `top_<n>_brand_domain`, `top_<n>_brand_<column>` | `brands[]`: `{rank: n, brand, domain, value}`; `<column>` is `visibility`, `sov`, or `pm` (mentions) |

### Date and chart behavior

- Default range is the last 30 available days.
- Default comparison is the immediately preceding equal-length period.
- Explicit primary and comparison windows must be complete pairs.
- Each explicit span is at most five years.
- Comparison length must equal primary length.
- Dates outside the project range fail before transport.

Default Historical granularity, by span:

- day for up to 122 days;
- week for up to 730 days;
- month for longer ranges.

SpaceCat sends the matching `auto_bucketing` value and returns the bucket start dates Semrush
sends.

### Response contract

Every response carries the Sentiment `scope` envelope: `organizationId`, `brand`, `projectId`,
`markets`, `tags`, `models`, `window`, and `comparisonWindow`.

Each page returns:

- `rows`;
- `offset`;
- `limit`;
- `total`, the exact row count (tag routes: the sibling set);
- `hasMore`;
- `nextOffset` only when a later page exists.

Semrush returns no row count, so every table is fetched whole and paged in memory. `total` is
absent only when Brand Rankings or Top 5 by Prompt fall back to server paging (see
"Performance and errors"). The tag routes never fall back.

Route responses:

- **historical**: `view`, `granularity`, `series: [{name, points}]`, and `notes`. For
  `view=sentiment`, `series` has one entry and `brand` echoes the requested brand, or is `null`
  when Semrush used the project's main brand.
- **brand-rankings**: `view` and a page of rows. Start/end pages add `window` (the evaluated
  window) under the LLMO-8524 rule.
- **concept-mentions**: `rows: [{brand, domain, mentions, concepts: [{concept, mentions}]}]`.
  Rows are ordered by `mentions` descending, then `brand`. Concepts keep the `config.data`
  column order. The route returns the whole bounded matrix without paging.
- **tag-performance**: a page of `{tag, label, level, hasChildren, prompts, brands}` rows, the
  children of `parentTag` (the root tags when absent). `level` is the number of `__` segments
  (roots are 1). `hasChildren` says whether `parentTag=<tag>` returns rows. A brand cell with no
  data under the tag has every metric `null`; a filler row has `prompts: null` and every brand
  metric `null`.
- **top-brands-by-prompt**: `metric` and a page of `{prompt, brands}` rows.
- **top-brands-by-tag**: `metric` and a page of `{tag, label, level, hasChildren, brands}` rows,
  with the same tree rules. A filler row has `brands: []`.

The dashboard returns:

- `historical`: the Rankings view at the default granularity;
- `brandRankings`: 10 date-range rows with `total`;
- `conceptMentions`: the full bounded matrix;
- `performanceChart`: one point per domain, merged from both scatter Elements by domain;
- `tagPerformance`: the first 10 root tags with `total`;
- `topBrandsByPrompt`: 10 visibility rows with `total`;
- `topBrandsByTag`: the first 10 root tags (visibility) with `total`;
- `partial` and safe block errors.

Failed independent blocks are `null`. They are not empty successful arrays. If either scatter
call fails, `performanceChart` is `null` and one error is reported for it. SpaceCat never
returns a half-merged chart.

### Response bounds

- Maximum 100 list rows.
- Maximum 500 characters for names, labels, tags, and domains.
- Maximum 2,000 characters for prompts.
- Maximum 25 brands per table row, chart series, or concept matrix.
- Maximum 5 brands per Top 5 row.
- Maximum 100 concepts.
- Maximum 25 notes.
- Maximum 366 daily, 262 weekly, or 61 monthly buckets per series.

A pivot column that is missing from `config.data`, or whose description is malformed, fails
the block (Product Analysis rule). SpaceCat never guesses a label for a hashed column.

### Authorization

Every route:

1. validates organization and brand UUID parameters;
2. uses `AccessControlUtil`;
3. verifies organization access;
4. resolves the brand within the organization;
5. verifies Serenity activation;
6. requires a brand sub-workspace;
7. rejects a sub-workspace equal to the parent workspace;
8. validates the project against the brand's `BrandSemrushProject` rows;
9. selects automatically only when one project exists;
10. returns safe project choices when selection is required.

Required capability is `brand:read`. FACS capability is `llmo/can_view`. The routes add no
new path parameters; `spaceCatId` and `brandId` are already classified.

### Performance and errors

- Per-call timeout is 12 seconds.
- Every table route and dashboard table block fetches the whole table in one unpaginated
  request, as the Semrush UI does, capped at 5,000 rows and 4 MiB. It sorts in memory
  (numbers numerically, strings by code unit, missing values last, stable) and slices the
  page with an exact `total`.
- Brand Rankings and Top 5 by Prompt give the full fetch 8 seconds. Over a cap or on that
  timeout they fall back to the server-paged request without `total`, using the time left of
  the 12-second budget. When less than 3 seconds is left, or on any other timeout, the route
  fails with 502 `elementsUpstreamError`; a dashboard block reports the timeout as a block
  error with status 504.
- The tag routes need the whole table to build the tree, so they use the full 12 seconds and
  have no flat fallback. Over a cap they fail with 502 `tagTreeUnavailable`; in the dashboard
  that is a partial block error.
- Measured payloads (Comsol, ChatGPT, 30 days, 2026-11-06): Brand Rankings 1,121 rows / 278 KiB
  / 1.9 s; Start/End 402 / 188 KiB / 2.4 s; Top 5 by Prompt 702 / 460 KiB / 1.9 s; Tag
  Performance 210 / 390 KiB / 3.6 s; Top 5 by Tag 212 / 109 KiB / 1.8 s. The caps leave about
  4–10× headroom. Tag Performance is about 1.9 KiB per row (the pivot is about 40 brands
  wide), so its 4 MiB cap binds near 2,200 rows, well before the 5,000-row cap.
- The eight dashboard calls, at concurrency five from the Semrush page session, took
  5.2–5.5 s across three runs; Concept Mentions alone took 5.2–5.5 s.
- Per-call retries are zero.
- Dashboard concurrency is five.
- Eight dashboard calls need at most two bounded rounds.
- Only `ElementsTransportError` becomes a partial block error.
- Detailed upstream errors remain in logs.
- Single-block route failures remain explicit upstream failures.

## Alternatives considered

| Approach | Pros | Cons | Verdict |
|---|---|---|---|
| Direct Semrush calls from ABV MCP | Fewer SpaceCat routes | Duplicates auth, exposes vendor grammar, adds credentials and egress | Rejected |
| Generic Element proxy | Flexible | Exposes UUIDs and raw filter ASTs, weak authorization boundary | Rejected |
| One public route per raw Element (15 routes) | Simple mapping | Leaks vendor structure and creates a large public surface | Rejected |
| Dashboard with all 15 data Elements | One call returns everything | 15 calls need three rounds, exceed the gateway budget, and use the S2S quota fast | Rejected |
| Dashboard with 10 calls (adding Historical Sources and Sentiment) | Fewer drill-down calls | Larger payload and more quota per load | Rejected (decided 2026-11-06) |
| Dashboard with 8 calls and view-selecting drill-down routes | Bounded payload and latency; every view reachable | More routes than one dashboard | Selected |

### Decision rationale

SpaceCat already owns the authenticated Semrush Elements boundary. Curated routes keep all
vendor details server-owned and give other approved clients a stable contract. View and metric
parameters keep the public surface at eight routes while every Semrush view stays reachable.

## Success criteria

### Functional requirements

- [ ] Every widget is present in the compact dashboard in its default view.
- [ ] Every other widget view is reachable through a drill-down route.
- [ ] Model, tag, brand, date, and comparison filters match the captured requests.
- [ ] Large tables support deterministic pagination with an exact `total`.
- [ ] Brand filter choices support bounded search.
- [ ] Independent block failures preserve successful blocks.
- [ ] One project auto-selects. Multiple projects return safe choices.

### Non-functional requirements

- [ ] The compact MCP result is below 50,000 serialized UTF-8 bytes.
- [ ] The dashboard completes within the API Gateway deadline.
- [ ] Client errors contain no vendor body, token, workspace ID, or internal Element details.
- [ ] ABV adds no Semrush credential, IMS client, direct egress, or secret.

### Validation plan

- [ ] Builder tests assert all 15 data Element payloads, including `auto_bucketing` and
      `CBF_brand`.
- [ ] Normalizer tests assert the field mapping, units, and bounds.
- [ ] Pivot tests cover decoding, a missing column description, and a malformed description.
- [ ] Top 5 tests cover flattening and dropped empty slots.
- [ ] Scatter tests cover the merge by domain and the failure of one scatter call.
- [ ] Pagination tests cover offsets 0 and 10, deterministic repeats, a short last page, an
      exact `total`, and no `total` on the server-paged fallback.
- [ ] Tag tree tests cover roots, `parentTag` children, `level` and `hasChildren`, unknown and
      leaf parents, filler rows for missing ancestors, sibling sorts, and 502
      `tagTreeUnavailable` over the caps.
- [ ] Invalid views, metrics, granularities, sorts, dates, incomplete pairs, and `brand` on a
      non-sentiment view fail before transport.
- [ ] Controller tests cover organization, brand, activation, sub-workspace, and project
      authorization, including a foreign-tenant 403 with no transport call.
- [ ] Service tests cover concurrency and partial results.
- [ ] Route, required-capability, FACS, and OpenAPI contract tests cover all eight routes.
- [ ] PostgreSQL integration tests cover all eight routes, S2S authorization denial, and
      malformed upstream responses.
- [ ] `npm run lint`, `npm run type-check`, `npm run docs:lint`, `npm test`, and
      `git diff --check` pass.
- [x] Route values match the Semrush UI for Comsol (ChatGPT, last 30 days): totals (Brand
      Rankings 1,121, Top 5 by Prompt 702), tag root and child orders, and the filtered tree.
- [x] Tag Performance paged latency is re-measured. Paged calls past offset 0 took 9.3-12.4 s,
      so the route uses a full fetch (in-memory sort and page; caps now 5,000 rows / 4 MiB).

### Integration test coverage

`test/it/postgres/serenity-competitor-performance.test.js` exercises the eight routes through
the real HTTP server, FACS and required-capability wrappers, controller authorization,
PostgreSQL/PostgREST brand and Semrush-project resolution, and response serialization. It
covers an authorized S2S consumer, a consumer that lacks `brand:read`, and a malformed
Element response that must become a sanitized `502`.

As in the Sentiment Analysis suite, the test intercepts only the exact Elements fetch paths
with deterministic response fixtures. All API, database, authorization, and non-Elements
network calls use their real integration paths.

## Dependencies

### External dependencies

- Semrush Elements API: read-only dashboard data.

### Internal dependencies

- Existing Elements transport and promise-token exchange.
- `BrandSemrushProject` ownership records.
- Sentiment Analysis filter, date, and scope helpers.
- Product Analysis pivot decoding.
- ABV MCP split-form catalog and `semrushGetPath`.

## Risks and mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Paged Tag Performance calls approach the 12-second budget | Confirmed | Medium | The route uses a full fetch (5.5-6.4 s, 400 KB for 210 tags) within the 12-second budget; over the 5,000-row / 4 MiB caps it fails with 502 `tagTreeUnavailable` (no flat fallback) |
| Large tables (1,121 and 702 rows) | High | High | Full fetch capped at 5,000 rows and 4 MiB; Brand Rankings and Top 5 by Prompt fall back to vendor-side pagination; the tag trees fail with 502 `tagTreeUnavailable` |
| Domain type cannot be filtered server-side | Confirmed | Low | Return `domainType` per row; offer no filter |
| Public S2S Elements quota (100 requests per hour, 400 per day per workspace) | Medium | High | One dashboard load uses 8 calls; confirm the MCP transport path; prefer drill-down routes |
| Pivot metadata changes | Low | Medium | Fail the block explicitly |
| Raw brand catalog is 1.6 MB | Confirmed | High | Search and page brands in `/filters` |
| The Historical block dominates the dashboard size | Medium | Medium | Default granularity bounds the points; the MCP recipe can trim series |
| Eight calls exceed the gateway deadline | Low | High | Concurrency five, no retries, 12-second call budget, two bounded rounds |
| One upstream block fails | Medium | Medium | Return partial results with safe block errors |

## Open questions

1. Which Elements transport path the MCP uses, given the public S2S quota of 100 requests per
   hour per workspace (about 12 dashboard loads).
   Deferred to the MCP recipe PR.

Resolved:

- The Top 5 default order matches the Semrush UI: `prompt desc` and `tag asc` (see "Sort
  allowlists").
- Start/end `visibility` stays a whole percentage, as Semrush returns it.

## References

- Semrush dashboard: https://www.semrush.com/enterprise/product/ai/page/793bed56-a35b-4073-aca4-b72d7d212f23
- Sentiment Analysis precedent: [sentiment-analysis-dashboard.md](sentiment-analysis-dashboard.md)
- Sentiment Analysis definitions: `src/support/elements/definitions/sentiment-analysis.js`
- Product Analysis pivot decoding: `src/support/elements/definitions/product-analysis.js`
- Tag display rules: `src/support/elements/definitions/topics.js`

## Revision history

| Date | Author | Changes |
|------|--------|---------|
| 2026-11-06 | Char | Initial draft from verified dashboard requests and probes; 8-call dashboard decided |
| 2026-11-06 | Char | Top 5 defaults verified against the Semrush UI (`prompt desc`, `tag asc`); start/end visibility kept as a percentage; MCP transport deferred |
| 2026-11-06 | Char | Live checks against prod: `filters.simple` replaces `typed_simple` (422); Brand Rankings default order matches Semrush; `rank` is the row position |
| 2026-11-07 | Char | Tag Performance route uses a full fetch with an exact `total` after paged calls measured 9.3-12.4 s; empty brand cells documented |
| 2026-11-07 | Char | Tag tree (`parentTag`, `level`, `hasChildren`, filler rows) on both tag routes; exact `total` on every table from a 5,000-row / 4 MiB full fetch; 502 `tagTreeUnavailable`; verify-only notes; live check against the Semrush UI |
