# Semrush Source Analysis dashboard

| Field | Value |
|-------|-------|
| **Status** | Review |
| **Author** | Char |
| **Created** | 2026-11-18 |
| **Updated** | 2026-11-19 |
| **Decided** | Pending approval of the LLMO-10159 pull requests |
| **Approvers** | API and ABV MCP owners |
| **Jira** | LLMO-7736, LLMO-7981, LLMO-10159 |

## Summary

SpaceCat serves four curated routes for the Semrush Enterprise AIO Source Analysis
dashboard. The Adobe Brand Visibility (ABV) MCP calls them through thin proxies and never
receives Semrush credentials or raw Elements access. This spec records the SpaceCat
contract. The ABV side, including the panel catalog and the presentation contract, is in
`aem-content-connectivity-services` `docs/specs/source-analysis.md`.

LLMO-7736 created the routes. LLMO-7981 aligned the request grammar and some sorts with
the live dashboard. LLMO-10159 brings the data to parity with the Semrush page: exact row
counts, the missing "Subtype" field, the Semrush page sorts and chart selections, the
correct URL citation count, the nested prompt and domain lists, and `null` for empty
cells.

## Problem statement

### Current state (before LLMO-10159)

A capture of the Semrush page on 2026-11-18 (Lovesac US-en, ChatGPT `search-gpt`, last 30
days) found these gaps in the SpaceCat responses:

| Area | Before LLMO-10159 | Semrush page |
|---|---|---|
| Row counts | No `total`; `hasMore` was guessed from a full page | "1-10 of N" under every table |
| Domain sort | `responses_with_citations_end desc` | "Citations / Date Range" descending (`prompts_with_citations`) |
| URL sort | `total_citations desc`, a column that holds the same grand total on every row, so the order was by URL text | "Citations / Date Range" descending (`prompts_with_citation`) |
| URL `citations` | `total_citations`: 272,285 on every row | Citations on the end date (`responses_with_citations_end`) |
| "Subtype" column | No field | `domain_subtype` |
| Topic prompts, Prompt domains | Always `[]`: Semrush returns one comma-joined string and SpaceCat read only arrays | Topic "Prompts" cell shows the prompts |
| Empty cells | 0 | Empty |
| Historical Trend | Top 10 by window mentions | 7 domains: most citing prompts on the latest date |
| AI Source Changes | Top 25 by absolute change | 10 sources: most current citations |
| AI Sources by Type | Upstream order (alphabetical) | Owned, Earned, Knowledge bases, Social, Benchmark Competitors, Other |

### Desired state

Each table and chart returns what the Semrush page shows for the same filters on the same
day, with the exceptions recorded under "Accepted differences".

## Goals and non-goals

### Goals

- Exact `total` on every table page.
- The Semrush page's primary sort on every table, with deterministic tie-breaks for paging.
- A field behind every Semrush column heading.
- Historical Trend, AI Source Changes and AI Sources by Type selection and order as on the
  Semrush page.
- `null` for an empty cell, never 0.
- Safe to deploy before the ABV MCP change (see "Compatibility").

### Non-goals

- Semrush titles, headings and row-count text. The ABV MCP owns presentation.
- Reproducing the Semrush page's 50,000-row download (see "Accepted differences").
- A brand filter. Source Analysis stays project-scoped (LLMO-7981).
- Caller-selectable sorts.

## Proposed solution

### Public routes

All routes are `GET` under `/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/source-analysis`:

| Route | Returns |
|---|---|
| `/filters` | Markets, models, tags, source types, available dates |
| `/dashboard` | The eight blocks, each table capped at 10 rows |
| `/citations` | One page of All Citations (`limit` 1-100, default 25) |
| `/performance?dimension=domain\|url\|prompt\|topic` | One page of a Performance tab |

Authorization, market resolution and the request filters are unchanged from LLMO-7736.

### Element inventory

| Block | Element ID | Shape |
|---|---|---|
| Historical Trend | `f85e63c5-bf5c-4b0c-bd6b-49abbcd9e0a1` | `line` (`lines`, `notes`) |
| AI Source Changes | `50b80f77-b600-4cd3-b82e-adaefd834494` | `scatter` (`data__mentions`) |
| All Citations | `404fb017-7e44-41ec-896f-7138f731da60` | `table` |
| AI Sources by Type | `1aa2a0b7-ae76-409d-8e4b-6a7ed5c43d38` | `donut` |
| Domain performance | `98b91d00-9531-4120-b3b5-17cc27489fce` | `table` (+ `userVariables`) |
| URL performance | `553cd819-d507-460d-a8ff-e34486bad3e1` | `table` (+ `userVariables`) |
| Prompt performance | `b74a8bfa-c08d-4f91-961f-a89da63a4b8a` | `table` |
| Topic performance | `5100d103-32d4-40dd-9736-af203b8b77e0` | `table` |

### How the Semrush page loads its tables

The Semrush page sends no `pagination`, `sort_columns` or `statistics`. It downloads each
whole table and sorts, pages and counts it in the browser. Semrush returns at most 50,000
rows per download:

| Table | Download | Rows downloaded | True row count |
|---|---|---|---|
| Domains | 10.7 MB | 15,153 | 15,153 |
| URLs | 36.6 MB | 50,000 | 59,839 |
| Prompts | 1.3 MB | 1,338 | 1,338 |
| Topics | 177 KB | 573 | 573 |
| All Citations | 51.2 MB | 50,000 | 249,583 |

SpaceCat cannot copy this: the downloads are too large for a Lambda request. It asks
Semrush to sort and count instead.

### Request contract (tables)

All Citations and the four Performance tabs send
`pagination: { limit, offset, sort_columns }` and
`statistics: { rowCount: { col: '*', func: 'count' } }`. The other three elements send
neither. The rest of the request grammar is unchanged (see the module comment in
`src/support/elements/definitions/source-analysis.js`).

Sorts (server-owned, not caller-selectable):

| Table | `sort_columns` | Semrush page column |
|---|---|---|
| All Citations | `prompt asc, date desc, position asc` | Prompt |
| Domains | `prompts_with_citations desc, domain asc` | Citations / Date Range |
| URLs | `prompts_with_citation desc, source asc` | Citations / Date Range |
| Prompts | `domain_count desc, prompt asc` | Domains Cited |
| Topics | `domain_count desc, topic_name asc` | Domains Cited |

The second column is the tie-break that keeps server paging stable. The page orders tied
rows differently; see "Accepted differences".

### Response contract

#### Page envelope

Each table page returns `rows`, `offset`, `limit`, `total`, `hasMore` and `nextOffset`:

- `total` is `blocks.data_statistics[0].rowCount`, the exact number of rows for the
  request's filters. A number or a numeric string is accepted.
- `hasMore` is `offset + returned < total`.
- `nextOffset` is `offset + returned`, present only when `hasMore` is true.
- Paging works past Semrush's 50,000-row download cap. Checked on 2026-11-19 (URLs 61,072
  rows, All Citations 253,792): offsets 50,000, 50,010 and 200,000 returned full pages,
  offset `total - 5` returned exactly 5 rows, and offset `total` returned none.
- SpaceCat omits `total` and falls back to "the page was full" when the row count is
  missing (no block, or `null`), invalid (not a non-negative integer: a boolean, a
  fraction, a negative number, text, a malformed block), or inconsistent with the page
  (smaller than `offset + returned` on a page with rows, or larger than `offset + returned`
  on a page shorter than `limit`). An empty page at or past the end (a large client
  offset, or a table that shrank between two calls) keeps its `total`.
- Semrush fills every page up to `limit` until the last one. Checked on 2026-11-19 with
  100-row pages (the route maximum) on all five tables, at offsets 0, 100, the middle,
  `total - 150`, `total - 100` and `total - 37`: each of the 30 pages had exactly
  `min(100, total - offset)` rows. So a short page with a larger count is a contradiction,
  not a normal page.
- SpaceCat never reports an estimated `total`. Each request writes at most one `warn` log, "Source Analysis table
  row count unusable; total omitted", with the workspace and one entry per affected table:
  the element key, offset, limit, returned rows, the reason (`missing`, `invalid` or
  `inconsistent`) and a bounded preview of the value. A dashboard call therefore logs once,
  not once per table.

The shared `pageEnvelope` helper that Sentiment Analysis and Competitor Performance use is
unchanged.

#### Table fields

The ABV MCP maps each Semrush heading to one field:

| Table | Semrush heading | Field | Raw column |
|---|---|---|---|
| Domains | Source Domain | `domain` | `domain` |
| Domains | Type | `sourceType` | `domain_type` |
| Domains | Subtype | `subtype` (new) | `domain_subtype` |
| Domains | Citations (end date) | `citations` | `responses_with_citations_end` |
| Domains | Citations Change | `citationChange` | `responses_with_citations_diff` |
| Domains | Avg. Position (end date) | `averagePosition` | `position_end` |
| Domains | Source Visibility (Date Range) | `visibility` | `visibility` |
| Domains | Citations (Date Range) | `promptsWithCitations` | `prompts_with_citations` |
| URLs | Source, Link | `url` | `source` |
| URLs | Type | `sourceType` | `domain_type` |
| URLs | Subtype | `subtype` (new) | `domain_subtype` |
| URLs | Citations (end date) | `citations` (changed) | `responses_with_citations_end` |
| URLs | Citations Change | `citationChange` | `responses_with_citations_diff` |
| URLs | Avg. Position (end date) | `averagePosition` | `position_end` |
| URLs | Citations (Date Range) | `promptsWithCitations` | `prompts_with_citation` |
| Prompts | Prompt, Domains Cited, URLs Cited, Total Citations | `prompt`, `domainCount`, `urlCount`, `citations` | `prompt`, `domain_count`, `url_count`, `citations_total` |
| Topics | Topic, Volume, Domains Cited, URLs Cited, Total Citations, Prompts | `topic`, `volume`, `domainCount`, `urlCount`, `citations`, `prompts` | `topic_name`, `topic_volume`, `domain_count`, `url_count`, `citations_total`, `prompts` |
| All Citations | Prompt, Model, Date, Source, Position, Tags | `prompt`, `model`, `date`, `source`, `position`, `tags` | same names |

"End date" is `effectiveWindow.endDate`, which comes from
`userVariables[0].closest_end_date`.

URL `citations` changed meaning. It read `total_citations`, which holds the grand total of
the whole table on every row (272,285 in the capture). It now reads the end-date count,
like the domain row. No consumer used the old value correctly.

#### Nested lists

Semrush returns a Prompt row's `domains` and a Topic row's `prompts` as one comma-joined
string. SpaceCat splits it:

- `domains`: on every comma (domain names never contain one).
- `prompts`: one by one only when Semrush's `prompt_count` proves the split. Semrush joins
  trimmed prompts with a bare comma, so a comma followed by whitespace ("durable,
  kid-proof") is always inside a prompt, and SpaceCat splits at every other comma. That
  split can only add pieces, never merge two prompts: a bare comma inside a prompt
  ("IKEA,Wayfair", "$1,000", "999,99 €") adds one. So when the split gives exactly
  `prompt_count` non-empty pieces, it is right ("Is it worth it?,3 seater sofa set" is
  two prompts). Otherwise, or without a count, SpaceCat cannot tell where one prompt ends:
  the list holds one item, the joined text as Semrush sends it, cut like any item. That is
  what the Semrush page cell shows, and no prompt is corrupted or dropped. A rule that
  guessed (for example "a comma between two digits is inside a prompt") could be fooled by
  two errors that cancel out, so it is not used.
- The proof assumes what Semrush does today: the text holds every prompt of the topic, and
  each prompt is trimmed before joining. A prompt missing from the text, or one that starts
  with a space, could make a wrong split match the count.
- Checked on 2026-11-19 on all 573 Lovesac topics: the proven split held for 542 topics,
  and every piece was one of the project's 1,338 prompts. None of those prompts has
  leading or trailing whitespace, and no split gave fewer pieces than `prompt_count`. The
  other 31 topics contain a price with a thousands separator ("$2,500", "$6,000"); each of
  their joined texts is exactly `prompt_count` known prompts joined by a bare comma.
- Each request that keeps at least one Topic row as joined text writes one `info` log,
  "Source Analysis topic prompts kept as joined text", with the workspace, the number of
  Topic rows, and the joined rows per reason: `countMismatchRows` (the split does not match
  `prompt_count`) and `noCountRows` (no usable count: null, 0 or less, or not a whole
  number). A jump
  in the first share means Semrush changed how it joins prompts; a jump in the second means
  it stopped sending `prompt_count`.

The server currently keeps at most 3 items per list, and cuts each item to at most 150
bytes of UTF-8 text without splitting a grapheme cluster (`Intl.Segmenter`): 150 ASCII
characters, 50 CJK characters or 37 emoji. A multibyte character, an emoji sequence or a
Devanagari vowel sign is kept or dropped whole. `domainCount` and `promptCount` keep the real
counts, so a shorter list shows that more items exist. The Semrush page shows a topic's
prompts as one cut-off line and does not show a prompt's domains, so nothing it shows is
lost. The limit keeps the current ABV recipe answer within the ABV MCP's 50,000-byte
response limit, which the ABV MCP measures in UTF-8 bytes (see "Compatibility"). It applies
to the dashboard and the list routes alike. The OpenAPI schema describes it as the current
limit, without `maxItems` or `maxLength`, so it can be raised later without a contract
change. An array is still accepted.

SpaceCat keeps the items in the order Semrush sends. That order is not stable: on
2026-11-18 the same topic's prompts came in one order from a full download and another
from a paged request, and the Semrush page's own cell changed its first prompt between
two loads. It is not alphabetical. The set of prompts was always the same. So the three
prompts SpaceCat keeps can differ between requests, as they do on the Semrush page.

#### Empty cells

A numeric cell is a number or a numeric string. Anything else (`null`, missing, empty
text, a boolean, other text) is `null`, the same rule as Product Analysis. A real 0 stays
0. In the capture, 12,845 of 15,153 domain rows had no end-date values. Every numeric
field in the row and chart schemas is `number | null`.

Text fields stay strings: a missing `sourceType` or `subtype` is an empty string, as
`sourceType` always was. The schema says so.

#### Charts

- **Historical Trend.** `topDomains` defaults to 7 (maximum 25;
  `SOURCE_ANALYSIS_TREND_TOP_N_DEFAULT`, shared by the route and the service). Domains
  rank by the prompts citing them on the latest date in the series, then by the window
  total, then by name. One unit ranks every domain: `y__prompts_with_mentions` when the
  element carries that column at all, else mentions. Dates compare as `YYYY-MM-DD`, so a
  date and a timestamp on the same day count as the same date. A domain with no point on
  the latest date ranks last. `series` lists each selected domain's points together, in
  rank order, dates ascending. In the capture, this picks the Semrush legend: lovesac,
  architecturaldigest, forbes, apartmenttherapy, goodhousekeeping, cozey, wayfair. The old
  rule (window mentions) picked ashleyfurniture instead of cozey.
- **AI Source Changes.** Up to 25 points ordered by current citations (`y`) descending,
  then URL count (`z`) descending, then source name. The Semrush page shows the first 10.
  One tie was observed (wayfair and ikea, both 81); the page shows wayfair (URL count 113)
  before ikea (103).
- **AI Sources by Type.** Owned, Earned, Knowledge bases, Social, Benchmark Competitors,
  then any type not in this list (alphabetically), then Other. No type is dropped: a
  renamed or new Semrush category keeps its row and goes before the catch-all Other.
  Before LLMO-10159 the types came in the upstream order (alphabetical), so a fixed list,
  and this placement rule, are new.

### Accepted differences

- **Row-count text.** The Semrush page shows "1-10 of 50000" for URLs and All Citations
  because of its download cap. SpaceCat returns the true `total` (59,839 and 249,583 in the
  2026-11-18 capture). The
  ABV MCP shows `min(total, 50000)` so the text matches the page (decided 2026-11-18).
- **URLs missing from the page's download.** The Semrush page's 50,000-row URL download is the same on every
  call, but it is not the top 50,000. It left out
  `apartmenttherapy.com/the-best-sofas-for-your-small-space-36633746` (1,258) and
  `goodhousekeeping.com/.../a60511074/lovesac-sactional-review` (1,199). SpaceCat sorts all
  rows, so these two URLs appear at rows 7 and 8. Copying the page would need the 36.6 MB
  download on every request. On 2026-11-19 (window 2026-10-21 to 2026-11-19) the page
  showed the first of them at row 7 and left out `lovesac.com/sactionals/shop/sectional`
  (1,119) instead, so only URL row 10 differed.
- **Order of tied rows.** Rows with the same value in the sorted column can appear in a
  different order than on the page. The page sorts its download in the browser and keeps
  Semrush's internal row order inside a tie: almost exactly the reverse of the download,
  with a few local swaps. No column explains that order. SpaceCat breaks a tie by the
  second sort column in "Request contract (tables)" (for Domains, URLs, Prompts and Topics
  the name: `domain`, `source`, `prompt` or `topic_name`, ascending, in the order Semrush
  sorts on its server) so that server paging is stable. Checked on 2026-11-19
  (Lovesac US-en, ChatGPT, 2026-10-21 to 2026-11-19):
  - Three downloads of the Prompts table came back in the same order.
  - Across 1,168 tied neighbouring pairs in that download, none of prompt text (byte or
    case-insensitive), URLs cited, total citations or prompt length explains the order;
    each is about half ascending and half descending.
  - No server sort matches the page's first 50 Prompts rows: `domain_count desc` alone,
    with `prompt asc` or with `prompt desc`. Dropping the tie-break would also let paging
    repeat or skip rows.
  - The page showed Prompts rows 9 and 10 ("ideas of living room furniture" and "What
    furniture pieces stand out ...", both 281 Domains Cited) in the opposite order to
    SpaceCat.
  Accepted with the ticket owner on 2026-11-19.

### Performance

`statistics.rowCount` added no measurable latency (two runs per table, 10-row pages):

| Table | Without row count | With row count |
|---|---|---|
| Domains | 2.5 s, 1.9 s | 2.4 s, 1.9 s |
| URLs | 2.1 s, 2.2 s | 1.9 s, 1.9 s |
| Prompts | 1.6 s, 1.6 s | 1.8 s, 1.9 s |
| Topics | 1.8 s, 1.5 s | 1.6 s, 1.5 s |
| All Citations | 1.7 s, 1.7 s | 1.4 s, 1.5 s |

A second check on 2026-11-19 (three runs each) gave the same picture: 1.4 to 2.8 s warm,
with or without the row count. The first call after an idle period was slower for the
old URL sort without a row count too (9.6 s), so a cold Semrush cache, not the row count,
causes it; this was already the case before LLMO-10159.

The per-call timeout (12 s) and the dashboard concurrency (4) are unchanged.

### Compatibility

Only the ABV MCP calls these routes at runtime (no UI does). The change is safe to deploy
before the ABV MCP change:

- `total` and `subtype` are new fields; the current recipe ignores or shows them.
- `null` cells pass through the recipe unchanged.
- The recipe sends `topDomains` explicitly, so the new default does not apply to it.
- The newly filled nested lists stay small. The current ABV recipe's size tests, run with
  worst-case rows carrying the new lists, `total` and `subtype`, all pass: the largest
  composed answer is 47,165 bytes and the largest raw trend reload 48,965 bytes (before:
  43,980 and 42,520). With 10 items per list, three of those tests passed the 50,000-byte
  limit (51,520 and 57,675 bytes), so the cap is 3 items of 150 bytes. The tests used
  items of 150 ASCII characters, which are 150 bytes. The ABV MCP measures UTF-8 bytes, so
  a cut by bytes keeps that worst case for every script; a cut by characters would not (one
  CJK character is 3 bytes, one emoji 4).
- Until the ABV MCP change deploys, some recipe text is out of date (for example "ten
  largest absolute changes"). The data is correct.

## Alternatives considered

| Approach | Verdict |
|---|---|
| A: download whole tables like the Semrush page | Rejected. Up to 51 MB and 14 s per table per request. |
| B: the Sentiment Change pattern (full fetch up to 1,000 rows, else server paging) | Rejected. The row count works on all five tables, and four tables exceed 1,000 rows. |
| C: server sort and `statistics.rowCount` | Selected. One call per table, exact counts, and the page's first rows except the two accepted differences above (URLs missing from the page's download, and the order of tied rows). |
| D: keep "no total" | Rejected. The Semrush page shows a row count under every table. |

## Success criteria

### Validation plan

- Unit: `test/support/elements/definitions/source-analysis.test.js` (sorts, row-count
  request, `total`/`hasMore`, unusable counts, fields, nested lists, `null` cells, chart
  order), `test/support/elements/source-analysis-service.test.js` (row-count warnings),
  `test/controllers/elements.source-analysis.test.js` (trend default 7),
  `test/openapi-contract/serenity-api.test.js` (schemas with `total`, `subtype` and `null`).
- Integration: `test/it/postgres/serenity-source-analysis.test.js` drives the four routes
  through real HTTP, authorization and PostgreSQL with Semrush Elements stubbed at the
  fetch seam.
- Dev: for the reference filters, `GET .../source-analysis/dashboard` returns 10-row
  tables with `total` and first rows equal to the Semrush page on the same day, except the
  accepted differences above; paging
  `/performance` with `limit=25` returns every row once.
- Local against prod data (2026-11-19, local server at this change, reference filters,
  window 2026-10-21 to 2026-11-19, compared with the Semrush page the same evening):
  AI Sources by Type (values, shares, order), the 7 Historical Trend domains, the 10 AI
  Source Changes sources, all first-page rows of Domains, Topics and All Citations, URL rows
  1-9 and Prompts rows 1-8 equal the page; the row counts read 15449, 61072, 1338, 573 and
  253792 (the page: 15449, 50000, 1338, 573, 50000). The two remaining differences are the
  accepted ones above.

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| Semrush stops returning `data_statistics` | `total` is omitted, paging falls back to the full-page rule, and a `warn` log names the element. |
| The row count is wrong. On Semrush SEO elements, server-side `statistics` makes `rowCount` unreliable (`src/support/seo/request-builders.js`). | Source Analysis counts were checked against the Semrush page: each count equalled the rows the page downloads for every table under the 50,000-row cap (15,153, 1,338 and 573 rows), and above the cap paging to the end returned exactly `total` rows. A count that contradicts its page is rejected and logged. |
| Semrush changes a sort, a legend rule or a category name | Re-verify the copied values (below); they sit in one module with tests. An unknown category keeps its row before Other. |
| A prompt contains a bare comma | The split gives more pieces than `prompt_count`, so the list holds the joined text as one item, as the Semrush page shows it. No text is lost. |

### Re-verification

Re-capture the Semrush Source Analysis page (reference filters as in the LLMO-10159
capture) when Semrush changes the page, and compare these values in
`src/support/elements/definitions/source-analysis.js` with it:

- `PERFORMANCE_SORT_COLUMNS` and `CITATIONS_SORT_COLUMNS`: the table sorts.
- `SOURCE_ANALYSIS_TREND_TOP_N_DEFAULT` and `normalizeHistoricalTrend`: the legend size and
  ranking rule.
- `normalizeSourceChanges`: the AI Source Changes order.
- `SOURCE_TYPE_ORDER` and `OTHER_SOURCE_TYPE`: the AI Sources by Type categories and order.
- `BARE_COMMA`: how Semrush joins a topic's prompts (a bare comma, prompts trimmed), and
  the two assumptions of the split proof in "Nested lists" (every prompt is in the text,
  no prompt has outer whitespace).
- The raw column for each heading in "Table fields" above.

## References

- Semrush page: `https://www.semrush.com/enterprise/product/ai/page/5fc3a6ad-d3f6-4d54-a9ee-63aa380eab75`
- LLMO-10159 Step 0 capture (attached to the Jira story)
- Sibling: `docs/specs/sentiment-analysis-dashboard.md`
- ABV MCP: `aem-content-connectivity-services` `docs/specs/source-analysis.md`

## Revision history

| Date | Author | Change |
|---|---|---|
| 2026-11-18 | Char | Created for LLMO-10159: exact totals, Semrush page sorts and chart rules, `subtype`, URL `citations` fix, nested lists, `null` cells. |
| 2026-11-19 | Char | AI review follow-ups: inconsistent row counts rejected and logged, paging past 50,000 rows verified, thousands-separator split rule, one trend ranking unit, unknown source types before Other, list limit described as current, re-verification list. |
| 2026-11-19 | Char | Talos and AI review follow-ups: decimal commas kept inside a prompt and the split checked against `prompt_count`, grapheme-safe cut, short pages with a larger count rejected, one row-count warning per request. |
| 2026-11-19 | Char | Third review round: the prompt split is kept only when `prompt_count` proves it, an empty page past the end keeps its `total`, and full 100-row pages verified. |
| 2026-11-19 | Char | Fourth review round: the split proof's assumptions stated with live evidence, the split bounded by `prompt_count`, and joined Topic rows counted per reason in one `info` log per request. |
| 2026-11-19 | Char | Local test against prod data recorded; accepted difference in the order of tied rows (Semrush's internal row order). |
| 2026-11-19 | Char | Second-opinion review: nested list items are cut by UTF-8 bytes (150), not code points, because the ABV MCP limits UTF-8 bytes. |
| 2026-11-19 | Char | AI review minor notes: both accepted differences named in the alternatives and validation plan, the tie-break column named per table, row counts dated, `noCount` includes negative counts. |
