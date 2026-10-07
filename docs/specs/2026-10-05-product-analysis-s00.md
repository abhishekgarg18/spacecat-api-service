# Product Analysis: S00 contract and evidence

Status: S06-S08 activate all four GETs, including prompt-details and compatible rankings prompt actions.
S09 adds combined HTTP/PostgreSQL acceptance for both transport paths and local FACS enforcement.
Source: `/Users/char/Desktop/abv-product-analysis-plan.md`, revision 2026-10-05.
Execution worktree: `spacecat-api-service--feat-product-analysis`,
branch `feat/product-analysis`, starting HEAD `25ece7cee`.

## Surface and ownership

The four-endpoint contract is under
`/v2/orgs/:spaceCatId/brands/:brandId/serenity/product-analysis`:

| Suffix | SpaceCat operation | Future ABV read-only POST operation |
| --- | --- | --- |
| filters | getSerenityProductAnalysisFilters | getProductAnalysisFilters |
| dashboard | getSerenityProductAnalysisDashboard | getProductAnalysisDashboard |
| product-details | getSerenityProductAnalysisProductDetails | getProductAnalysisProductDetails |
| prompt-details | getSerenityProductAnalysisPromptDetails | getProductAnalysisPromptDetails |

The source of truth is `docs/openapi/product-analysis-contract.yaml`,
which references `product-analysis-api.yaml`, with schemas/examples in the
existing shared files. S06-S08 add all four GETs to active `api.yaml`.
All operations now have `x-implementation-status: active`, without 501 placeholders.
The S09-approved error-documentation correction includes existing shared-helper
JSON/plain-text envelopes and existing 401/409 statuses. Successful schemas,
selectors and the four-operation surface are unchanged.
The dedicated Product Analysis contract
and real-controller suites validate its JSON Schema 2020 responses separately
from the existing Serenity contract fixtures.

SpaceCat owns IDs, credentials, mappings, normalized fields and sort expressions.
ABV will own only the four parent operations and composition. No element,
full-response, annotation or wrapper-specific public operation is allowed.
The separate OpenAPI contract isolates this sizable planned surface instead of appending
it to the already 5,000-line Serenity path file.

All dispatch modes must reuse `authorizeBrandSubWorkspace`, organization access,
the active Serenity gate and non-deleted brand-owned project resolution.
The organization parent-workspace fallback is forbidden. S06-S08 add the
existing `brand:read` S2S and `llmo/can_view` FACS maps; the existing Elements
controller needs no new controller wiring in `src/index.js`.

## Identity verified on 2026-10-05

Scoped authenticated SpaceCat site/brand reads, ABV organization resolution,
and `getSourceAnalysisFilters`'s authoritative market-selection response agree:

| Entity | Verified value |
| --- | --- |
| Organization | THE LOVESAC COMPANY |
| SpaceCat organization | `e07a0aae-b794-41f6-9622-a602203c5a3e` |
| Brand | `cb84e91a-f7e9-488b-8220-e0d031941cd7` (Lovesac) |
| Base site | `d04f59a7-3962-40fa-99eb-bf47faa95026`, `https://lovesac.com` |
| Brand's own sub-workspace | `3cbb3c36-4985-4650-8b0a-bd87969af6f2` |
| Selected US/en project | `cb4f6443-e01f-4075-a586-85511f136e31` |
| Other owned US/es project | `7bd2689c-d93a-4511-ba72-2f2ebe9cfce2` |
| Parent organization workspace, not permitted here | `ad76b37d-4104-421f-98f4-c4daf7585c8f` |
| Brand Serenity state | active |

The browser project matches the US/en mapping. Omitting project selection returns
two safe market choices, not implicit US/en. The initial direct production
PostgREST attempt failed internal-host DNS; verification used supported
authenticated API reads instead. A CLI-session single-market upstream read
returned 401 without a Semrush promise token; that is not an ownership success.

## Frozen evidence

`test/fixtures/product-analysis/inventory.json` accounts for **20 distinct data
elements, eight distinct filter elements, and three wrapper-only IDs**. It
records each parent section/view, formatting, date prefix, simple/advanced
selection placement, bucket and sort baseline. Existing P1/P4/P5 and
F3/F4/F5/F8 constants are identified for reuse, not duplicated in source yet.

Generated dated captures:

- `inventory-capture.json`: all 28 public API-key reads, plus offset-2 probes.
- `operators-capture.json`: all ten UI string operators on `prompt`.
- `tag-operators-capture.json`: the same operators on `tags`.
- `dates-capture.json`: unequal custom comparison and all available dates.

These are **excerpts**, not full upstream responses or facade results. Each
block keeps at most two rows and its actual returned row count. Long response
text is marked as a truncated excerpt. M1 keeps the full 50-column pivot
dictionary only; no query templates, SQL mappings, owner records, headers,
cookies, keys, bearer/promise tokens or raw render configuration are captured.
Captures were generated through the existing S2S Elements transport with the
production Vault key held only in process memory. They are not Lambda assets.
Live numbers are dated evidence, not permanent production assertions.

All 20 data and eight filter elements succeeded over the public v4 API-key
envelope. M1 retains all 50 pivot mappings with pagination. M1/M5/M6/D5/P1/P2/P3/P4
return two-row pages, exact statistics and changed offset-2 rows. P7 returns one
row and a successful empty offset-2 page, preserving closest-date metadata.
M4 reports ten available rows; this remains a fixed top-ten widget.

**Catalog pagination differs:** F1/F2/F6/F7/F8 ignore limit and offset. The
captured source row counts are 42,768 / 50,000 / 50,000 / 92 / 42,768, respectively;
their first rows are identical at offset 2. F3 returns ten model rows despite
limit 2. F4 honors the two-row preview and reports 112, which does not prove that
hierarchy processing returns 112 unique UI rows. F5 returns 127 dates despite
limit 2. No facade may present these as universally server-paginated catalogs.
Use bounded local output where necessary and expose `paginationMode`, `returned`,
`reportedTotal`, `totalAvailable`, and source `complete` separately.
An unknown total is null; a capped 50,000-row source is not a complete catalog.
Resolution against an incomplete/failed catalog must fail closed, not broaden
to all products/brands or claim an absent value definitively does not exist.

## Approved input bounds

The user approved these limits during S00:

| Input | Limit |
| --- | --- |
| Advanced root | AND/OR group, never a raw leaf |
| Columns | `prompt`, `tags` only; translated to server-owned mappings |
| Group depth | Four group levels including root |
| Total AST nodes | 50, including groups and leaves |
| Leaf value | 512 UTF-8 bytes |
| Original serialized advanced JSON | 4,096 UTF-8 bytes |
| Entire percent-encoded GET query | 8,192 bytes, excluding the leading `?` |
| Selected table/catalog page | 1-100 rows; default five |
| Offset | 0-10,000 |
| Default complete serialized output | At most 28,672 UTF-8 bytes |
| Every accepted larger output | Strictly less than 50,000 UTF-8 bytes |

Reject over-budget inputs, do not clamp or truncate them. Depth is structurally
encoded in finite schemas; total nodes/UTF-8/raw-query checks are explicit
extension keywords and must also be enforced by S06's runtime validator.
Schema validation alone cannot validate duplicate URL keys, date ordering,
UUIDv4, catalog membership, or the original JSON's whitespace bytes.

Use only canonical query names; no duplicate aliases or raw vendor overrides.
`models` and `tags` are repeated form arrays, as are presentation selections.
`brand` and `product` remain single-select. Omission of models means `search-gpt`;
`modelScope=all` explicitly selects all models and conflicts with `models`.
Labels resolve from F3, not a permanent model enum. Preserve hierarchical tags.
No segment input is accepted until a real authorized segment catalog exists:
the inspected project's segment list is empty and its UI control is disabled.
Unsupported/unknown query keys are explicit 400s, never silently ignored.

### Advanced Filter operators

UI option values were inspected directly, then tested through public transport
on the main performance element. The public operator vocabulary uses these
verified spellings:

| UI label | Public/upstream spelling |
| --- | --- |
| = | eq |
| != | neq |
| Begins with | begins_with |
| Does not begin with | not_begins_with |
| Ends with | ends_with |
| Does not end with | not_ends_with |
| Contains | contains |
| Does not contain | not_contains |
| RegExp contains | regexp_contains |
| URL match | url_match |

Acceptance is not a promise that every column/value produces non-empty data.
For example, matching a URL pattern against a prompt can legitimately return
zero. Nested AND/OR grouping must survive translation without flattening.

**User-approved exception (2026-10-05): Tags supports only `contains` and
`not_contains` in the public facade.** The browser offers all ten operators,
but public probes rejected the other eight with 400. Equality also failed with
an array value. These probes do not establish whether a different browser
payload would work; the user explicitly approved the smaller supported subset
instead of requiring further investigation. Schemas reject unsupported Tags
combinations clearly. Do not silently drop them or claim full Tags-operator
parity. Prompt retains all ten operators.

## Dependency and filter-coverage maps

These are published mapping declarations rechecked on all three pages, not
guesses from widget names. They are frozen in the inventory for the catalogs.
Only the supported subset of context is forwarded to each element.

| Filter | Advanced dependencies |
| --- | --- |
| F1 main brands | prompt conditions |
| F2 main products | brand, current dates, models, prompt conditions |
| F3 models | none; project only |
| F4 hierarchical tags | none; project only |
| F5 dates/comparison | prompt conditions |
| F6 detail-product fallback | current dates, models, prompt conditions; not brand |
| F7 legacy tags | models, prompt conditions |
| F8 response brands | none; project only |

M1/M2/M3/M5/M6 and D1-D6 declare advanced prompt/tags mappings. M4 declares
prompt/tags/model/date mappings, but its optional brand uses a simple scalar
and it has no global product mapping. Prompt-page P1/P2/P4/P5/P6/P7/P8 declare
tags, not advanced prompt conditions or global product/brand filters; P4 alone
maps its Responses-specific brand selection. P3 declares dates only. Exact
prompt selection is `filters.simple.keyword`. Return `filterCoverage` for each
requested block; unsupported inherited context is explicit, never claimed as
applied. Do not strip whole mixed AND/OR groups and pretend the remainder is
equivalent: translate only semantically supported groups or reject the
unsupported combination explicitly in the owning section.

## Dates and remaining historical uncertainty

Default primary dates are the last 30 UTC days inclusive, including today.
Default comparison is the immediately preceding equal-length period.
Explicit primary and comparison dates require complete, non-inverted pairs;
**custom comparison lengths may differ**. A 30-day primary plus a three-day
comparison succeeded over public transport. Do not inherit Sentiment's
equal-length-only rule or Source's 366-day cap.

F5 currently exposes **2026-06-01 through 2026-10-05**, 127 days. Querying that
entire available period succeeds. `all-time` means the actual available bounds
for the resolved project/context, not an arbitrary historical start. Preserve
Elements notes marking backfill boundaries and never fabricate missing points.

The UI All time choice resolved to a `last_6_months` URL during this capture,
without an independently observed new data request. This is not proof of a
maximum six-month restriction. Historical maximum span/backfill beyond this
project's available dates and month/year preset boundary behavior remain
**unverified**; S06 date implementation must pin UTC/calendar/leap-day behavior,
and S17 must compare presets under the same applied context. Do not self-approve
a cap, guess a wire token, or claim historical backfill has been verified.
Custom public preset names are defined in the schema independently of vendor
URL spellings.

## Dispatch, normalization and actions

The selectors in plan section 9 are preserved exactly. All composite previews
stay fixed; explicit paging/sorting is for one selected table only.
Schema inputs reject incompatible selectors before any data call.
S08 completes S07's approved prompt-action deferral. Both rankings entry points
now target implemented prompt-details with exact prompt and decoded model context.
The S08 user approved omitting incompatible actions with an explicit
`actions.omittedReason`, rather than dropping inherited advanced conditions.
The S08 user also approved preserving the carried product verbatim as navigation
context without another product-catalog lookup or P1-P8 product filtering.
Response-brand filtering is explicit-only: omission applies no filter and
performs no F8 lookup. Explicit values resolve through F8, never F1/F2/F6.
The user also approved rejecting malformed KPI aggregate values (missing values,
blank strings, booleans and non-finite/non-numeric values) rather than normalizing
them to successful nulls. Empty card arrays, explicit null, zero, finite numeric
strings and position sentinels remain valid; other S03 normalization is unchanged.

| Parent | Selected sections | Composite data legs |
| --- | --- | --- |
| dashboard | concepts, changes, trend, leaderboard, performance (explicit date-range/start-end view) | M1-M6 |
| product-details | metrics, rankings, trend; mandatory exact product | D1-D6 |
| prompt-details | sources (explicit date-range/latest view), query-fanout, responses, visibility (week/month), rankings, response | P1/P3/P4/P5/P7 |

Sort aliases use the normalized names. Resolve them to an owning section's
server-owned column map with deterministic identity ties; concept sort IDs
must exist in the returned dictionary. `mentions` for performance maps to
`responses_with_mentions` or `_end`, not raw mentions. Product rankings expose
`daysWithMention` from mentions, `responses` from days, and `visibilityPercent`
on its already-0-100 scale. Tables keep raw mention counts and hidden sentiment/
change fields. Main KPI/trend visibility and share of voice remain fractions.
Start/end deltas are within-period, not comparison-window growth.

Concepts expose one ordered dictionary and numeric/null vectors, not repeated
labels or hard-coded hashes. Charts use one ordered `fields` vector and compact
positional points; null is not zero. Do not average daily averages to replace
upstream aggregates. Defaults display seven trend products and ten scatter
points without applying those choices as global product filters.

Response tables return bounded previews (512 UTF-8 bytes) with a `truncated`
flag and known/unknown boolean state. Full text is P8 only through
`section=response`, requiring one selected model and `responseDate`.
Never truncate a full response and mark it complete to meet the byte budget.
Budget failure returns an explicit choice/error, after the dashboard fallback
described below. Closest-date bounds are reported separately from requested dates.

Actions share **wire-ready flattened date context once** and carry only
body overrides. Merge and revalidate against the destination operation; resolve
paths from its registered catalog. Advancing five returned rows means +5,
not the upstream lookahead size. Product/prompt/model/conditions/project
must survive drill-downs, without inadvertently filtering prompt elements
by an inherited product.

Successful empty arrays differ from failed null blocks. Unrequested blocks are
omitted entirely. Errors are bounded/sanitized and `partial` agrees with them.
No raw models, upstream configuration, SQL or credentials appear in output.
The entire serialized response, including actions/notes/errors, is budgeted.

Ambiguous selections use `ProductAnalysisSelectionChoices`: an authorized
scope, catalog dimension, and bounded normalized choices, never a guessed value.
Oversized results use `ProductAnalysisBudgetChoices` with explicit parent-operation
retry actions. GET request examples are also stored centrally in `examples.yaml`.

**Amendment (2026-10-06, user-approved after live Lovesac verification):** the
default dashboard (`section=all`) measured about 29.7 KB with real data, over the
28,672-byte default budget. Two changes apply before a budget choice is returned:

1. Dashboard table and chart fractions are rounded to 8 significant digits.
   Integers (counts, ranks, offsets) stay exact.
2. If a `section=all` dashboard still exceeds its budget, the historical trend
   keeps only the selected metric (`fields: [date, <metric>]`), the response is a
   200 with `trimmed: { historicalTrend: "metrics" }`, and `actions` offers
   `section=trend` to load all trend metrics. Nothing is removed silently.

`ProductAnalysisBudgetChoices` (`outputBudgetExceeded`) applies only when a response
still does not fit after that fallback, and to every other endpoint and section.

## Remaining gates

- S05 annotation decision (2026-10-05): the user approved retaining Elements
  notes and omitting the separate notes API from this delivery. The server-side
  API-key probe of the recorded v3 notes path returned HTTP 401; successful
  transport and non-empty schema remain unverified. This no longer blocks the
  approved delivery scope, but is an explicit annotation-parity exception.
  Preserve `notes` and `annotationAvailability` under the unchanged schemas.
  Do not call the separate notes API, use cookie transport, invent a v4 notes
  URL or claim complete separate-annotation support.
- S06 implements runtime AST/raw-query checks, per-section sort mapping, complete
  response byte budgets, date presets and explicit mixed-filter coverage.
  The supplied UI screenshots verify Last 2 months as August 5 through October 5,
  2026, inclusive. Month/year subtraction clamps to the last valid calendar day.
  F4's complete-source inference now requires unpaged row/statistic agreement;
  the frozen hierarchy discrepancy remains incomplete and fails closed for selection.
  **Superseded on 2026-10-06 (user-approved, live verification):** with that rule every
  live `tags` selection failed with 503, because the F4 statistic counts raw rows
  (112) and the unpaged tag tree has 93 tags. Paged F4 also returned tag names that
  differ from the page (for example `branded` instead of `type__branded`). F4 is now
  always read unpaged, like the Semrush page, and paged locally. The unpaged tree is
  treated as complete (below the 50,000-row cap); `reportedTotal` keeps the statistic
  for information only. Unknown tags still fail with 400.
- S06 adds controller/route/FACS/S2S and scoped PostgreSQL integration checks for
  the two active routes. S09 completed the broader four-route acceptance: the
  four-route PostgreSQL suite ships in this PR.
- S17: maximum historical behavior, complete facade/UI parity, output thresholds
  for real compositions, annotation decision, and deployed environment mapping.

The original S00 milestone was contract-only. S06 wires filters/dashboard,
S07 adds product-details, and S08 activates prompt-details. Full-repository tests/coverage remain
deferred until PR readiness. No commit, push, PR or deploy is authorized here.
