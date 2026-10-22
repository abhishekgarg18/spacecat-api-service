# Semrush Sentiment Analysis dashboard

| Field | Value |
|-------|-------|
| **Status** | Decided |
| **Author** | Char |
| **Created** | 2026-09-24 |
| **Updated** | 2026-10-21 |
| **Decided** | 2026-09-24 |
| **Approvers** | API and ABV MCP owners |
| **Jira** | LLMO-7837, LLMO-8522, LLMO-8524, LLMO-8526, LLMO-8528 |

## Summary

Add curated SpaceCat APIs for the Semrush Enterprise Sentiment Analysis dashboard. Adobe Brand Visibility MCP will call these APIs through thin proxies and will not receive Semrush credentials or raw Element access.

## Problem statement

### Current state

The Semrush dashboard contains ten visible blocks and five filter Elements. Large tables are loaded as full browser datasets. The Concept Sentiment Explained block has 82,173 rows for the current Lovesac scope. The Semrush UI fetches only the first 50,000 rows.

SpaceCat already owns the Semrush Elements transport, promise-token exchange, S2S access, brand sub-workspace resolution, project ownership checks, timeout policy, and safe error mapping.

### Desired state

SpaceCat exposes six dashboard-specific read routes. The compact dashboard includes every visible block. Four large table families support vendor-side pagination. The MCP composes these routes into a response below 50 KB.

### Gap analysis

- No curated Sentiment Analysis routes exist.
- The raw dashboard responses exceed the MCP result budget.
- Raw brand and product filter catalogs contain 41,530 and 14,248 values.
- Semrush silently ignores some malformed filter columns.
- The Sentiment Over Time Element ignores requested bucket values.

## Goals and non-goals

### Goals

- Reproduce all ten visible dashboard blocks.
- Support brand, competitor, model, tag, product, date, and comparison controls.
- Paginate every large table at the Element request.
- Preserve successful blocks when independent dashboard blocks fail.
- Keep Semrush credentials, Element UUIDs, filter grammar, and sort mappings in SpaceCat.
- Keep the compact MCP result below 50 KB.

### Non-goals

- A generic Elements proxy.
- Direct Semrush access from the MCP repository.
- Arbitrary Element UUIDs, filter abstract syntax trees, or sort columns.
- Pixel-level reproduction of the Semrush UI.
- New authentication, credentials, secrets, or egress in the MCP deployment.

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

`/v2/orgs/:spaceCatId/brands/:brandId/serenity/sentiment-analysis`

| Route | Purpose |
|---|---|
| `GET /filters` | Markets, models, tags, dates, and bounded brand or product choices |
| `GET /dashboard` | Compact initial result with all ten blocks |
| `GET /sentiment-changes` | Paginated Sentiment Change rows |
| `GET /product-sentiment` | Paginated Sentiments Over Product rows |
| `GET /tag-sentiment` | Paginated Sentiment by Tag rows |
| `GET /concepts` | Paginated Concept Sentiment Explained rows |

Chart routes are deferred because the chart payloads fit in the compact dashboard. The internal service keeps one method per visible block.

### Element inventory

#### Filter Elements

| Filter | Element UUID |
|---|---|
| Brand | `b7db694c-be9a-4f6e-a6a8-e32ef5f38b2e` |
| Tags | `9ac64203-5e9b-4dea-9895-587a0dcd800e` |
| Product | `28554224-0a8d-4a18-81f2-530ca446ec39` |
| Model | `810aed33-3521-4a76-a1de-b64f800ab894` |
| Date and comparison | `31bf2ad6-8af8-4558-ae62-aea34c252109` |

#### Data Elements

| Block | Element UUID |
|---|---|
| Sentiment Change | `ba62a018-03bc-40d8-8602-be24975dd4f0` |
| Sentiments Over Product | `82446528-71e4-4785-a8f9-1c03fb2fbf17` |
| Neutral Sentiment | `c9f50fe4-9624-49db-ae93-0a60851d47a9` |
| Sentiment by Tag | `324c9c6a-2f30-426c-9bce-d692b5a5e52b` |
| Negative Sentiment | `cd15f410-6a36-44cc-a999-bc518b9d0be8` |
| Positive Sentiment | `f1654bdb-389b-4a49-8b67-76d973db43b9` |
| Brand Sentiment Leaderboard | `07c6bde9-61b0-49f7-abec-e459af5fd994` |
| Sentiment Over Time | `2f287d40-6c50-47cb-b5a7-da155b95c48f` |
| Mentions by sentiment | `a20e0ebb-8aac-4fd0-ad0f-a52ba66f7ed5` |
| Concept Sentiment Explained | `d201cf6e-3f6b-40b2-9dfd-2e177b5917fe` |

Element UUIDs remain fixed server constants.

### Request contract

Shared optional query fields:

- `projectId`;
- `brands`;
- `models`;
- `tagPaths`;
- `products`;
- `startDate` and `endDate`;
- `comparisonStartDate` and `comparisonEndDate`.

List routes also accept:

- `limit`, default 25 and maximum 100;
- `offset`, default 0;
- route-specific `sortBy`;
- `sortDirection`, `asc` or `desc`.

The filters route accepts:

- `filter`, absent, `brands`, or `products`;
- `search`, maximum 200 characters;
- `limit` and `offset`.

SpaceCat maps public sort enums to fixed vendor columns and appends deterministic tie-breakers.
The default-sorted Sentiment Change table is the exception. It uses the Semrush page order
(see "Sentiment Change order and total").

### Vendor request grammar

- Set top-level `project_id` and `filters.simple.project_id`.
- Omit `filters.advanced` when no advanced filters exist.
- Never send `{op: "and", filters: []}` because Semrush returns 422.
- Build one `or` group per multi-select field.
- Use only `CBF_brand`, `CBF_tags`, `CBF_product`, `CBF_model`, and the four captured date columns.
- Duplicate date values in `filters.simple` only for Sentiment Change and Sentiments Over Product.
- Use `comparison_data_formatting: "join"` for tables and charts.
- Use `comparison_data_formatting: "union"` for positive, neutral, and negative metrics.
- Omit comparison formatting for Mentions by sentiment.
- Send `pagination: {limit, offset, sort_columns}` for all table requests, except the
  default-sorted Sentiment Change full fetch, which sends no `pagination` (LLMO-8522).

### Date and chart behavior

- Default range is the last 30 available days.
- Default comparison is the immediately preceding equal-length period.
- Explicit primary and comparison windows must be complete pairs.
- Each explicit span is at most five years.
- Comparison length must equal primary length.
- Dates outside the project range fail before transport.

The Sentiment Over Time Element ignores `auto_bucketing`. SpaceCat fetches daily points and aggregates normalized rows:

- day for up to 122 days;
- week for up to 730 days;
- month for longer ranges.

Week buckets start on Sunday.

### Response contract

The dashboard returns:

- positive, neutral, negative, and total mention metrics;
- ten Sentiment Change rows, in the Semrush page order with an exact `total`
  (see "Sentiment Change order and total");
- ten product rows;
- ten tag rows;
- the complete bounded brand leaderboard, one row per brand, sorted by `total`
  descending and then `brand` ascending (the Semrush chart order; Semrush returns
  three rows per brand sorted by segment value, so SpaceCat sets the order, LLMO-8526);
- bounded Sentiment Over Time points with actual ISO dates;
- ten concept explanation rows;
- page metadata for every table;
- `partial` and safe block errors.

Failed independent blocks are `null`. They are not empty successful arrays.

Each page returns:

- `rows`;
- `limit`;
- `offset`;
- `hasMore`;
- `nextOffset` only when a later page may exist;
- `total`, only on Sentiment Change pages served by the full fetch (see below).

Sentiment Change pages, on both the sentiment-changes route and the dashboard
block, also return `window: { startDate, endDate }` (YYYY-MM-DD). It is the
window Semrush evaluated, as opposed to the requested window in `scope.window`,
read from `blocks.userVariables[0].closest_start_date` and `closest_end_date`.
Semrush labels its two sentiment columns with these dates, for example
"Sentiment September 20, 2026". The dates are the closest dates with data, so
they can differ from the requested window. `window` is omitted unless the first
`userVariables` row is an object whose two dates are valid calendar dates (bare,
or an ISO date-time whose leading date is kept as sent) in order. A `null` date
counts as not sent. SpaceCat never derives `window` from the request, and
consumers should not fall back to `scope.window` for the column labels. When
upstream sent closest dates that were dropped, the service logs them at debug
level as a diagnostic aid (LLMO-8524).

Semrush does not return a row count. The API therefore returns an exact `total`
only where SpaceCat holds the whole table: the default-sorted Sentiment Change table.
Every other page reports only `hasMore` and `nextOffset`.

### Sentiment Change order and total

Added for LLMO-8522. The Semrush page shows the Sentiment Change table in an order
that SpaceCat did not reproduce, and it shows a row count ("1-10 of 192").

Live findings (2026-10-19, Lovesac US-en, ChatGPT, last 30 days):

- The Semrush page sends no `pagination` and no `sort_columns`. It downloads the whole
  table and stable-sorts the rows by `sentiment_end` ascending in the browser. Tied rows
  keep the server's order.
- The unpaginated server order was the same on every call. A paginated request returns
  a different order, and no `sort_columns` value reproduces the tie order.
- Applying this order to the unpaginated response gave the same first 10 rows as the
  Semrush page, and the row count matched the pager (192).
- Server paging needs the SpaceCat tie-break. Without it, 25-row pages skipped 56 of 192
  rows and repeated 56 rows.

Behavior:

- Without `sortBy`, the sentiment-changes route and the dashboard's Sentiment Change
  block send one UNPAGINATED request. SpaceCat stable-sorts the rows by `sentiment_end`
  ascending, compared by code unit, with non-string values last. Ties keep the server
  order. SpaceCat then applies `offset` and `limit` in memory and returns an exact
  `total`, `hasMore`, and `nextOffset`.
- The full fetch is used for at most 1,000 rows. Above the cap, SpaceCat discards the
  download and sends the current paged request with the tie-break
  (`sentiment_end asc, concept asc, prompt asc`). That response has no `total`.
- An explicit `sortBy` keeps server paging with the tie-break and no `total`.
- `window` is returned the same way on both paths.

Row-cap enforcement. Semrush cannot cap an unpaginated request by rows. SpaceCat
therefore bounds the unpaginated download by bytes: 1 MiB, through the transport's
`maxResponseBytes` limit. A body over the limit is cancelled and raises a typed
`ElementsResponseTooLargeError`, a subclass of `ElementsTransportError`. SpaceCat then
falls back to server paging. A body within the limit that has more than 1,000 rows also
falls back. The cap counts the same object rows that `total` reports.

Time budget. One Sentiment Change request, the full fetch plus any fallback, stays
within the normal 12-second call budget, so the dashboard keeps its two-round bound
(2 x 12 s). The full fetch has a 6-second timeout (the slowest measured full fetch took
4.5 s). The fallback paged call gets only the time that remains. When less than 3
seconds remain, SpaceCat skips the fallback and returns a 504 for that block. When
SpaceCat's own full-fetch timeout fires (a typed `ElementsTimeoutError`), the request
also falls back. A real 504 from Semrush does not fall back, so an overloaded Semrush
gets no second call. The size check runs before the status check, so an upstream error
body over 1 MiB also falls back; the paged call then reports the upstream status. Any
other upstream failure is returned as is, without a second request. Each fallback writes
an info log with the reason, workspace, project, and full-fetch duration.

Measurements (2026-10-19, Lovesac US-en, from the Semrush page session):

| Request | Rows | Bytes | Latency |
|---|---|---|---|
| 30 days, ChatGPT, unpaginated | 192 | 76 KB | 1.8 s |
| 365 days, ChatGPT, unpaginated | 165 | 66 KB | 2.7 s |
| 365 days, all models, unpaginated | 1,185 | 474 KB | 4.5 s |
| 365 days, all models, paged, limit 1001 | 1,001 | 399 KB | 3.3 s |

Rows are about 400 bytes each, so 1,000 rows are about 400 KB. The 1 MiB limit leaves
headroom for longer prompts (up to 2,000 characters) and still stops a runaway download.

Alternatives for the row cap:

| Approach | Verdict |
|---|---|
| A: a paged count probe (limit 1001), then the unpaginated request | Rejected. The probe costs almost as much as the full fetch (399 KB, 3.3 s), so every request pays about twice. |
| B: always unpaginated; the cap only decides whether to return `total` | Rejected. The download is unbounded on large projects. |
| C: one unpaginated request with a byte limit, falling back on overrun or above 1,000 rows | Selected. One call in the normal case, and the download is bounded. |

Under approach C, a table over the cap costs the full download plus one paged request,
on every page request and every dashboard load. With about 400 bytes per row, this
applies to tables of about 1,001 to 2,600 rows; larger tables stop at the 1 MiB limit
and download less. The 365-day, all-models table above (1,185 rows) is in this range.
This cost is accepted: the 1,000-row cap is the decided bound (LLMO-8522). Raising it
or building the over-cap page from the downloaded rows would be a separate decision.

Paging consistency. Every page is a separate request. Pages agree with each other only
while the upstream tie order is stable and the table stays on the same side of the
bounds. If `total` appears or disappears between pages, the table crossed a bound or a
request fell back. Clients should restart paging from offset 0 once. If `total` changes
again, they should keep paging without relying on `total`, because a slow upstream can
make it flip on every page.

### Response bounds

- Maximum 100 list rows.
- Maximum 500 characters for names and labels.
- Maximum 2,000 characters for prompts.
- Maximum 4,000 characters for quotes.
- Maximum 100 nested text values.
- Maximum 25 leaderboard brands. Semrush returns 10 brands; 25 is only an upper
  bound, applied after sorting so it keeps the highest totals.
- Maximum 366 daily, 262 weekly, or 61 monthly chart buckets.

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

Required capability is `brand:read`. FACS capability is `llmo/can_view`.

### Performance and errors

- Per-call timeout is 12 seconds. A Sentiment Change request (full fetch plus any
  fallback) shares one 12-second budget: 6 seconds for the full fetch, and the rest for
  the fallback.
- Per-call retries are zero.
- Dashboard concurrency is five.
- Ten dashboard calls need at most two bounded rounds.
- Only `ElementsTransportError` becomes a partial block error.
- Detailed upstream errors remain in logs.
- Single-block route failures remain explicit upstream failures.

## Alternatives considered

| Approach | Pros | Cons | Verdict |
|---|---|---|---|
| Direct Semrush calls from ABV MCP | Fewer SpaceCat routes | Duplicates auth, exposes vendor grammar, adds credentials and egress | Rejected |
| Generic Element proxy | Flexible | Exposes UUIDs and raw filter ASTs, weak authorization boundary | Rejected |
| One public route per raw Element | Simple mapping | Leaks vendor structure and creates a large public surface | Rejected |
| Curated SpaceCat dashboard and drill-down routes | Preserves trust boundary and bounded responses | Requires explicit builders and normalizers | Selected |

### Decision rationale

SpaceCat already owns the authenticated Semrush Elements boundary. Curated routes keep all vendor details server-owned and give other approved clients a stable contract. Thin MCP proxies avoid duplicated validation and authentication.

## Success criteria

### Functional requirements

- [ ] All ten visible blocks are present in the compact dashboard.
- [ ] Brand, model, tag, product, date, and comparison filters match captured requests.
- [ ] Four table families support deterministic vendor-side pagination.
- [ ] Filter choices support bounded brand and product search.
- [ ] Independent block failures preserve successful blocks.
- [ ] One project auto-selects. Multiple projects return safe choices.

### Non-functional requirements

- [ ] The compact MCP result is below 50,000 serialized UTF-8 bytes.
- [ ] The dashboard completes within the API Gateway deadline.
- [ ] Client errors contain no vendor body, token, workspace ID, or internal Element details.
- [ ] ABV adds no Semrush credential, IMS client, direct egress, or secret.

### Validation plan

- [ ] Builder tests assert all 15 Element payloads.
- [ ] Normalizer tests assert bounds and response fields.
- [ ] Pagination tests cover offsets 0 and 10, deterministic repeats, a short last page, and no total.
- [ ] Sentiment Change full-fetch tests cover the stable `sentiment_end` order with ties in the server order, an exact `total`, every row exactly once at limit 25, the 1,000-row cap boundary, the byte-limit fallback, and server paging for an explicit `sortBy` (LLMO-8522).
- [ ] For the reference filters, on the same day, the first 10 Sentiment Change rows and `total` match the Semrush table and pager (LLMO-8522).
- [ ] Concept pagination reaches data beyond offset 50,000.
- [ ] Invalid columns, operators, sorts, dates, and incomplete pairs fail before transport.
- [ ] Controller tests cover organization, brand, activation, sub-workspace, and project authorization.
- [ ] Service tests cover concurrency and partial results.
- [ ] Route, required-capability, FACS, and OpenAPI contract tests cover all six routes.
- [ ] PostgreSQL integration tests cover all six routes, S2S authorization denial, and malformed upstream responses.
- [ ] `npm run lint`, `npm run type-check`, `npm run docs:lint`, `npm test`, and `git diff --check` pass.
- [ ] Production route values match the Semrush UI for Lovesac US English.

### Integration test coverage

`test/it/postgres/serenity-sentiment-analysis.test.js` exercises the six routes through
the real HTTP server, FACS and required-capability wrappers, controller authorization,
PostgreSQL/PostgREST brand and Semrush-project resolution, and response serialization.
It covers an authorized S2S consumer, a consumer that lacks `brand:read`, and a malformed
paginated Element response that must become a sanitized `502`.

The integration harness's existing Counterfact containers mock Project Engine and User
Manager but do not expose the Elements API. The Sentiment Analysis suite intercepts only
the exact Elements fetch paths with deterministic response fixtures. All API, database,
authorization, and non-Elements network calls still use their real integration paths.

## Dependencies

### External dependencies

- Semrush Elements API: read-only dashboard data.

### Internal dependencies

- Existing Elements transport and promise-token exchange.
- `BrandSemrushProject` ownership records.
- ABV MCP split-form catalog and `semrushGetPath`.

## Risks and mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Filter catalogs exceed response budgets | High | High | Paginate and search brands and products |
| Concept dataset grows beyond browser limits | High | High | Vendor-side pagination with no exact total |
| Large Sentiment Change table makes the full fetch slow or large | Medium | Medium | 1 MiB byte limit and 1,000-row cap; fall back to server paging with the tie-break |
| Semrush changes its unpaginated tie order | Low | Low | Rows page exactly once only while the tie order is stable between requests; a change can repeat or skip tied rows across pages and would drift from the Semrush page. Re-run the LLMO-8521 parity check after Semrush changes |
| A table crosses the full-fetch bounds while a client pages | Low | Low | `total` appears or disappears between pages; clients restart paging from offset 0 once, then keep paging without relying on `total` |
| Semrush ignores malformed columns | Confirmed | High | Validate all fields before transport |
| Ten calls exceed the gateway deadline | Medium | High | Concurrency five, no retries, 12-second call budget; the Sentiment Change full fetch and its fallback share one 12-second budget, so the dashboard keeps two bounded rounds |
| Long date ranges create large charts | Medium | Medium | Aggregate daily rows into bounded week or month buckets |
| One upstream block fails | Medium | Medium | Return partial results with safe block errors |

## Open questions

None.

## References

- Jira: https://jira.corp.adobe.com/browse/LLMO-7837
- Semrush dashboard: https://www.semrush.com/enterprise/product/ai/page/e87465fb-af24-47c1-bb74-2674030eb3f5
- Source Analysis precedent: `src/support/elements/definitions/source-analysis.js`
- Source Analysis tests: `test/support/elements/definitions/source-analysis.test.js`

## Revision history

| Date | Author | Changes |
|------|--------|---------|
| 2026-09-24 | Char | Initial decided design from verified dashboard requests and probes |
| 2026-09-28 | Copilot (PR review fixes) | Recorded the ticket-specific POC test strategy from the Source Analysis precedent (F-3) |
| 2026-09-28 | Char | Approved the focused-test approach, corrected the Source Analysis route count, and reworded the tag-grammar description in the operator guide (G-1, G-3, G-4, G-9, G-10) |
| 2026-09-28 | Copilot (PR review fixes) | Removed LLMO-7837 changes from repository-wide guidance and clarified that public brand filters use Semrush brand names (F-10, F-11, F-12) |
| 2026-09-28 | Copilot (PR review fixes) | Added PostgreSQL integration coverage for all six routes, authorization denial, and malformed upstream handling |
| 2026-10-19 | Char | Sentiment Change pages return the evaluated `window` from Semrush `closest_start_date`/`closest_end_date` (LLMO-8524) |
| 2026-10-19 | Char | Default-sorted Sentiment Change uses the Semrush page order with an exact `total`, a 1,000-row cap enforced through a 1 MiB byte limit, and a server-paging fallback (LLMO-8522) |
| 2026-10-19 | Char | Renamed from `LLMO-7837-sentiment-analysis-dashboard.md`: the spec covers several tickets, so its name no longer carries one |
| 2026-10-21 | Char | Dashboard tables (Sentiment Change, Sentiments Over Product, Sentiment by Tag, Concepts) return ten rows, matching the Semrush page (LLMO-8528) |
