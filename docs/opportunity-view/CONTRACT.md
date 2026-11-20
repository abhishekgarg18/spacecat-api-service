---
title: Lean Opportunity View API
status: implemented
last_verified: 2026-10-26
---

# Lean Opportunity View API

## Scope and authority

A read-only API contract shared by SpaceCat, the opportunity UI, and MCP consumers: a lean, greenfield wire contract rather than a serialization of any internal read model.

The executable schemas live in `../openapi/` (`schemas.yaml`, `examples.yaml`, `opportunity-view-api.yaml`) and define each type's exact fields. This document defines the common semantics and the validation gates.

All nine families are implemented and covered end to end. Consumer cutover, publication, and deployment remain separate steps; nothing here implies them.

## Route and body

```http
GET /sites/{siteId}/opportunity-views/{opportunityId}?locale=fr_fr
```

Served by `src/controllers/opportunity-view.js`. The path parameter is named `opportunityId`, which
the ASO composite resolver reads for its type-scoped item branch; `test/routes/facs-capabilities.test.js`
pins that name and the route's LLMO-only gating.

```json
{
  "type": "generic-opportunity",
  "variant": "content-optimization",
  "opportunityId": "019ee51b-4d13-72c8-a31c-0315777ab8b5",
  "asOf": "2026-10-05T14:40:12.000Z",
  "opportunityUpdatedAt": "2026-10-04T09:12:00.000Z",
  "opportunityStatus": "NEW",
  "summary": { "projectedTrafficLost": 0, "projectedTrafficValue": null },
  "report": {
    "title": "Improve landing-page content",
    "description": null,
    "tags": [],
    "guidance": null
  },
  "rows": []
}
```

- `type` is the stored raw opportunity type, not a new family alias.
- `variant` is present only where it selects a consumer rendering variant. Classification uses stored type/tags/title before display text is localized; changing locale does not change the variant.
- `asOf` is the data-freshness stamp: the latest valid recorded update among the authorized inputs used by the view (the opportunity and its visible suggestions), with creation time as a record fallback. It is not the date the app prints in an opportunity's header; that is `opportunityUpdatedAt`. It is null when no valid recorded timestamp exists; it is never the request clock or a snapshot token. Hidden suggestions cannot contribute to it.
- `opportunityUpdatedAt` is the opportunity's own `updatedAt`, falling back to its `createdAt` when that is absent or invalid: the date the app shows as the opportunity's "Updated" date. `asOf` is later than it whenever a suggestion changed after the opportunity did. It is null only when neither is a valid timestamp, a state a stored record cannot be in. Use it for "last updated" and `asOf` for freshness; the offsite narrative pages read `report.updatedAt`, which equals it whenever the opportunity's own `updatedAt` is valid.
- `opportunityStatus` is the stored opportunity status (`NEW`, `IN_PROGRESS`, `IGNORED` or `RESOLVED`), passed through as stored and not enumerated by the schema; null when the record carries none. The view does not gate on it: an `IGNORED` or `RESOLVED` opportunity still returns its rows. A consumer that shows an opportunity only while it is active (the app does so for the offsite narrative, Wikipedia and Cited Platforms pages) reads it.
- `summary` contains type-specific header metrics. `report` contains curated structured content. `rows`, `facets`, and `warnings` exist only where meaningful for that family.
- Numeric data is finite numbers or null. Real zero stays zero. Missing, blank, boolean, and non-numeric values do not become fabricated measured zeroes.
- Record-carried text can be localized; type-invariant copy, formatting, labels, colors, and column/action catalogs belong to consumers or OpenAPI.
- Navigation links are HTTP(S)-allowlisted or null. One exception: a `toc` entry's `href` is an
  in-page fragment (`#...`) or null, because a table of contents links only within its page. A reference the stored record keeps as a
  root-relative path stays one, as the FAQ sources do, since the alternative is dropping a real
  reference for want of an origin; anything that is neither form is dropped rather than passed
  through, so a consumer never renders a `javascript:` value this view handed it. Raw internal
  data, localization maps, source versions, and telemetry do not escape through the body.

No pagination in the first contract version: return the complete view dataset. Info Gain's terminal top-ten list is a domain slice, not pagination. Never silently truncate a response to satisfy transport size. Later opt-in pagination can be additive; changing the full-set default requires a consumer-contract decision. A field the client explicitly asks to leave out (Prerender's `excludeAiSummary`, see "Prerender: `excludeAiSummary`") is not truncation: every row is still returned, and the default response is unchanged. Nor is a lighter body a client asks for by name (Prerender's `mode`, see "Prerender: modes"): it answers a different, complete question, and without the parameter the response is unchanged.

## Authorization and input loading

1. Reuse the installed authentication/FACS wrappers and the native site-membership and opportunity-ownership checks. Native FACS may return 403 before the handler for hidden, missing, or foreign items. Controller/service 404 applies when that layer is reached.
2. Resolve the supported builder by raw type before loading suggestions. An unsupported or not-yet-implemented type returns 404 on this endpoint, without reading suggestions. Existing raw opportunity/suggestion endpoints are unchanged.
3. Validate only the parameters declared for that type. Reject extra keys, malformed values, and repeated scalar parameters.
4. Load only the declared statuses, then enforce opportunity ownership before projection and before deriving source-scoped URLs. The view performs no writes at all: a GET does not mutate, so nothing here creates, grants or resurrects a row.
5. The row feed answers to the native suggestions route. The route is mapped to `opportunity:read`, but every family except Info Gain projects suggestion rows, and `GET /sites/{siteId}/opportunities/{opportunityId}/suggestions` requires `suggestion:read`. The handler therefore re-asserts that route before touching the feed. Info Gain is report-only and stays on `opportunity:read` alone. The full S2S capability set is per family, because the stored sources re-assert their own routes too: `opportunity:read` for every family, plus `suggestion:read` for every family with rows, plus `site:read` for Prerender and Summarization (their source routes are mapped to it). A consumer holding only the first two reads a 403 on those two types.
6. Parallelize independent reads only. Configuration/store selection and authorized-URL derivation precede sources that depend on them.
7. Required input failures return an HTTP error, never a partial successful view: never an unrestricted or a healthy-empty result.

Source-failure policy is in "Stored source states" below, and the short version is that an OUTAGE degrades to a partial 200 with null affected fields and a warning code, while a DENIAL fails the view closed. The one source whose denial degrades instead is agentic hits, because it is loaded after that check and its route is deliberately not exposed to S2S. For what that means to an S2S consumer, see the S2S note under "Stored source states". Every source must still enforce its own native authority **before any data read**, and a degraded source contributes no data: its warning does not confer access.

**No product-tier filtering.** The endpoint applies none, and `src/controllers/opportunity-view.js` imports nothing from the ASO Summit PLG surface: no entitlement-tier check, no suggestion-grant lookup. The rows are the opportunity's own authorized suggestions in the declared statuses. A tier limit on LLMO data, if one is ever wanted, needs its own LLMO-scoped model and belongs in a separate decision.

A source-dependent classification that cannot be evaluated is unknown, not a guessed current/fixed classification. Affected `buckets` and deployment state are nullable; clients must handle null safely and cannot infer action eligibility from unknown state. Preserve genuinely known stored facts. Prerender's experiment records are the one source that is not treated this way: when they cannot be read, its rows are classified from their stored markers alone and the view warns (see "Stored source states").

## Domain inputs and consumer work

Stored opportunity content is independent of the suggestion feed. Suggestion-derived summaries and report fields use only the authorized visible set and change with it. This includes Prerender averages, affected pages, and segments. External content follows its own authority and never resurrects a row the feed does not hold. The one documented fallback is Wikipedia, which serves the stored report's own embedded recommendations when the feed is empty, flagged as `recommendationSource: "embedded"` with a null `suggestionId` on every row. Embedded rows carry `status: "NEW"` and `buckets: ["current"]`, as the app builds them.

Each family owns its domain calculations. The shell does not summarize returned rows or impose a universal project/filter/facet/sort pipeline.

Clients own tabs, presentation sorting, free-text search, and CSV formatting when those operations are expressible from the emitted data. Server parameters remain only for domain arithmetic or input selection, such as Agentic period/agent attribution, Commerce store scope, and Summarization citation context. The one exception is Prerender's `excludeAiSummary`: it selects no rows and changes no arithmetic, it only leaves one heavy field out of the body (see "Prerender: `excludeAiSummary`"). Prerender's `mode` is the other: it selects a lighter body for a named consumer need, the list card's figures or the search over the summaries the lean body leaves out (see "Prerender: modes").

### Identity and grouped actions

- Display identities are legible and unique in their documented list scope, without hashes.
- Persisted suggestion and brief mutation targets are real IDs or null; display labels never become mutation targets.
- Grouped rows include curated `suggestions[]` content and per-suggestion state, primary first. Consumers must not derive per-item target subsets from an aggregate row status.
- Emit `edgeDeployed` separately from the optimization/status-tier label. Rollback uses actual edge deployment and the type's membership rules, including stale-but-edge-deployed suggestions.
- Info Gain uses the original source ordinal as a snapshot-local display identity; duplicate/empty producer keys remain labels. Durable deep links require a stable producer identity and are not promised here.

### Ranking and exports

Prerender uses a **global** traffic-normalization ceiling for a stable score across tabs. This is an intentional change from selected-bucket normalization, not a parity claim. Its high-impact display is uncapped; the 100-target deployment limit belongs to the deploy operation. Next to it, every page and path row carries `highImpactTabScores`, the app's own per-tab score, and the report carries `highImpactDeploySuggestionIds`, the app's domain-wide tracking list, so a client can reproduce the app's high-impact order and deploy payload exactly (see "Prerender: modes"). TOC/Summarization retain their type-specific parent high-impact selection before tab narrowing and their documented top-100 display rule.

CSV generation is client-side. Each exportable type declares the dataset with client tabs cleared, relevant server input selectors retained, granularity, and exact columns. FAQ/TOC/Summarization/Readability/Freshness flatten nested suggestion content; Agentic/Prerender export rows. Curated raw export metrics are included when the selected export needs them. Commerce has no export. Exact definitions and content fields must be pinned by schemas and fixtures before cutover.

## Families

29 raw types across 9 families. The suggestion-status set is per type and is the detail most likely
to regress silently, so it is part of the contract rather than an implementation detail.

| Family | Raw types | Suggestion read | Stored sources |
|---|---|---|---|
| Generic Narrative | `generic-opportunity`, `backlinks-analysis`, `hreflang`, `canonical` | NEW, PENDING_VALIDATION, SKIPPED, FIXED | none |
| Competitor | `offsite-competitor-analysis` | NEW, PENDING_VALIDATION, SKIPPED, FIXED | none |
| Info Gain | `info-gain` | **none** (report-only) | none |
| Wikipedia | `wikipedia-analysis` | NEW, PENDING_VALIDATION, SKIPPED, FIXED | none |
| Robots Blocking | `llm-blocked` | all statuses, one read | none |
| Cited Platforms | `reddit-analysis`, `youtube-analysis`, `cited-analysis`, `offsite-linkedin-analysis` | NEW, PENDING_VALIDATION, SKIPPED, FIXED | none |
| Agentic Errors | `llm-error-pages-404`, `-403`, `-5xx` | all statuses, one read | none |
| Page Suggestions | `headings`, `faq`, `generic-autofix-edge`, `toc`, `missing-structured-data`, `semantic-value-visibility`, `multimedia-video`, `readability` | NEW, PENDING_VALIDATION, SKIPPED, FIXED | agentic hits (optional) |
| Page Suggestions | `meta-tags`, `content-freshness` | + IN_PROGRESS | agentic hits (optional) |
| Page Suggestions | `summarization` | NEW, PENDING_VALIDATION, SKIPPED, FIXED | citations sheet, geo experiments |
| Page Suggestions | `commerce-product-page-enrichment` | + OUTDATED | commerce config |
| Page Suggestions | `commerce-product-catalog-enrichment` | + IN_PROGRESS, OUTDATED | commerce config |
| Prerender | `prerender` | all statuses, one read | edge-deployed URLs, deployed-prerender URLs, scrape status, geo experiments |

A type absent from this table has no view and returns 404 before any suggestion read.

A `storeView` query value is matched against the published facet values verbatim, with no
normalization. That is deliberate, and it is not the same question as the trailing-slash
normalization that decides whether a suggestion URL sits under a scope: a consumer echoing a
value this view published always matches, and a value it never published is rejected rather than
guessed at. Nothing is both rejected here and matched there.

### Prerender: `excludeAiSummary`

`prerender` declares one query parameter, `excludeAiSummary`. It exists because the largest
prerender views exceed the 6 MB Lambda response limit (see "Response size" below).

- Accepted values: exactly `true` and `false`. The default is `false`.
- Any other value, a blank value or a repeated parameter is 400
  `Invalid opportunity view parameter: excludeAiSummary`. The check runs before any read.
- Any other type that receives it is 400, as for every undeclared parameter.
- `false` or absent: the view is exactly the default view. Every page row carries `aiSummary`.
- `true`: no page row carries the `aiSummary` key. The key is absent, never `null`, because
  `null` already means "this page has no summary". Domain and path rows never carry it.
- Nothing else changes. The rows, their order, `summary`, `report` and `warnings` are the same as
  in the default view.

**The second read path.** A client that needs `aiSummary` for specific rows reads it from the
native suggestion route, keyed by the row's `suggestionId`:

```http
GET /sites/{siteId}/opportunities/{opportunityId}/suggestions/{suggestionId}
```

- The value is `data.aiSummary`. The view passes that field through unchanged when it is a string
  (`flatten` in `prerender.js`), so both paths give the same value. The view reports a non-string
  value as `null`; the native route returns it as stored.
- The route requires `suggestion:read`, which every caller of a prerender view already holds (see
  "Authorization and input loading").
- A row with a `null` `suggestionId` has no suggestion to read.
- The native route applies its own rules, which the view does not (for example the ASO Summit PLG
  suggestion grant). It can therefore answer 404 for a row the view returns. Treat that as "no
  summary available" for that row, not as a failure of the view.
- No consumer needs the summary of every row at once: the UI expanded row needs one, the gated
  preview up to three, and the MCP only the rows it returns. UI free-text search over the summary
  text was the one exception; RFC #109, Leg 3, Phase 5 (LLMO-8464) answers it with
  `mode=ai-summary-matches` rather than pagination (see "Prerender: modes").

`PENDING_VALIDATION` is part of the default set: a suggestion awaiting validation is pending
work, and it tiers directly after `NEW`. Families that read every status always included it.

This matches the app. The app loads `PENDING_VALIDATION` only behind `FT_LLMO-1102`, and that
flag is fully released:

- In LaunchDarkly production it is on for every organization, with no targets, no rules and no
  prerequisites. It has not changed since 2025-11-10 (checked 2026-10-16, LLMO-8460).
- So the view evaluates no flag for it. A consumer shows the rows and counts as returned. It
  does not filter `PENDING_VALIDATION` out.
- LLMO-8495 removes the flag from the app.
- If the flag ever gets targeting again, that is a contract change. The view must then evaluate
  it for the site's organization (RFC #109, decision 2).

The Robots Blocking headline follows the same rule. `summary.newSuggestions` is the page's
"N new suggestions": `byStatus.NEW` plus `byStatus.PENDING_VALIDATION`. Rows and `byStatus` keep
every status.

One consequence is customer-visible and intended. On `commerce-product-page-enrichment`, whose
buckets are exclusive, a `PENDING_VALIDATION` suggestion appears under `current`, where that UI
gives it no tab at all.

### Prerender: modes

`prerender` also declares `mode` (LLMO-8464, RFC #109, Leg 3, Phase 5). Every mode answers to the
same authorization and reads the same authorized suggestion feed; a mode only skips the inputs its
body does not use. `ai-summary-matches` reads no stored source, but it still runs the authorization
each one re-asserts before its read (site access, the LLMO entitlement, the source route's FACS and
S2S capability; `authorizeViewSources` in `sources.js`, through the same access functions the
loaders call), so it answers 403 to exactly the callers the complete view refuses. An outage of one
of those checks does not fail it, as an outage only degrades the complete view. Its body carries no
`warnings`, by design: it reads no source data, so an access-check outage changes nothing it
returns, and the check is logged (`source access check failed`).

| `mode` | Body | Reads | For |
|---|---|---|---|
| `full` (default) | the complete view | feed, every stored source, live traffic | the detail page, the MCP |
| `summary` | `LeanOpportunityPrerenderSummaryOnly`: identity, `summary`, `warnings` | feed, every stored source; no live traffic | a list card's figures, one request per site |
| `ai-summary-matches` | `LeanOpportunityPrerenderAiSummaryMatches`: `rowIds` | feed; every stored source's authorization, no read | the page's free-text search |

- Any other value, a blank or a repeated value is 400 `Invalid opportunity view parameter: mode`.
  Any other type that receives it is 400. `excludeAiSummary` is accepted with every mode and only
  changes the complete view.
- `summary` is the complete view's `summary`, computed by the same code from the same inputs. The
  summary never reads live traffic, so the request does not load it and `warnings` never carries a
  `traffic-*` code. The stored-source rules are unchanged: a denial is 403, an outage a warning.
- `ai-summary-matches` needs `aiSummaryContains` (1 to 512 characters, counted in code points, not
  only whitespace), and that parameter is rejected with any other mode. `rowIds` are the `id`s of
  the page rows whose stored summary contains the text, case-insensitively and untrimmed, as the
  app's search matches it, sorted. The rows are the view's canonical rows, so a duplicated URL is
  matched by the summary of the row the view keeps. Domain and path rows never carry a summary (0
  of 6,975 domain and 0 of 26 path suggestions in prod on 2026-11-02 had one). The ids come from
  the feed at request time: a client that matches them against a view it fetched at another time
  ignores an id with no row there.

Three fields serve a client that renders the app from the lean view:

- `hasAiSummary` on every page row, present with and without `excludeAiSummary`: whether the page
  has a non-empty stored summary. The app offers to expand exactly those rows.
- `highImpactTabScores` on page and path rows (null on domain rows): the app's own high-impact score
  for each tab its high-impact filter places the row in. It is `highImpactScore`'s formula with the
  app's ceiling: the highest eligible traffic (live traffic >= 20, page and path rows) of that tab,
  not of the whole view. The filter's tab rule differs from `buckets` in one term: a running
  experiment does not make a row Fixed there, so such a row is scored for Current (reproduced, not
  fixed). Null below the floor or when traffic failed; when a deployment source failed, Current and
  Fixed are null too, because the rows of those tabs, and so their ceilings, are unknown.
- `report.highImpactDeploySuggestionIds`: the suggestion ids the app attaches to a domain-wide
  deploy so the experiment tracks those pages. The Current tab's eligible PAGE rows, scored against
  their own highest traffic (path rows excluded, unlike the tab scores), best first, at most 100,
  with a synthetic id dropped after the cut. The app breaks a tie in score by its table order, which
  for an equal traffic is storage order; the view breaks it by traffic, then URL, then id, so it is
  stable. Null when traffic or a deployment source failed.

`highImpactScore`, the global score, is unchanged; the MCP sorts by it.

What the modes cost, from the stage timings of the complete view in prod (CloudWatch, 2026-10-19
to 2026-11-02, 84 prerender views, measured before the modes shipped): the feed read, which is
about all an `ai-summary-matches` request does, was p50 132 ms, p95 1.2 s, max 1.8 s; the feed
plus the stored sources, a `summary` request without the traffic lookup it skips (up to 4.5 s),
was p50 390 ms, p95 3.2 s, max 3.6 s. The largest view in that window (7.5 MB uncompressed) read
its feed in about 1.0 s and its sources in about 2.0 s.

### The opportunity's title travels in the report

Competitor, Wikipedia, Robots Blocking and Info Gain carry `report.title`, the same slot and the
same treatment the narrative families already gave it. The root stays closed:
the title is stored, localizable, record-carried text, which is what a report holds, and the
placeholder a consumer shows for a missing one is its own copy rather than a value this view
invents.

Cited Platforms carries it too, inside a report that always exists. When no dashboard is stored,
its dashboard-derived sections are empty containers and `hasDashboard` is `false`, so the heading,
tags and description render in both states and the KPI cards and performance sections render only
when `hasDashboard` is `true`. `title` is nullable in every family that carries it, so a consumer
already needs its own fallback for a stored-null title.

Agentic Errors is the one family without it. It has no report and no consumer that reads a title,
and inventing a container for data nobody reads is what the anti-bloat rule below forbids.

Wikipedia also carries the rest of the opportunity's own narrative: `report.description`
(localized), `report.tags` (stored string tags) and `report.guidance` (stored, never localized;
null when absent or malformed). They have the Generic Narrative report's exact shape and parsing,
because the Wikipedia page shows them the same way: the description in its overview, the tags as
pills, and the guidance as its recommendation card and AI-generated badges (LLMO-8465). The other
offsite narrative slots (`source`, `observations`, `rationale`, the guidance text in `data`) are
deliberately absent: no stored `wikipedia-analysis` record carries them (all 4,025 production
records checked on 2026-10-21), and the app never sets the AI rationale for these records. If a
future `wikipedia-analysis` record does store one of them, the view keeps dropping it until this
contract adds the slot.

Each `report.comparison` row also carries the article badges the app's comparison table shows for
it (`features`: `hasInfobox`, `hasToc`, `hasLeadImage`, `hasFeaturedArticle`, `hasGoodArticle`, each
a stored boolean or null) and its article link (`url`, http(s) only, else null; a null `url` means
the row shows no link, as in the app). The brand row's come from the analysed article itself, so
they equal the same five flags of `article.features` and `article.wikipediaUrl`.
Every active production record with competitors stores these flags and a link on each competitor
(2,368 records checked on 2026-10-21).

Info Gain's brand object renames the stored `brandName` to `report.brand.name`. The contract is
greenfield and nothing is cut over, so there is no compatibility surface; it is recorded here
because a consumer porting from the UI's field names will look for the old one.

### Per-suggestion content is the record-carried value

A curated suggestion carries the values stored on that suggestion, not the type's boilerplate.
Six rules follow from it, and each had a counterexample worth naming:

- **The customer's edit wins.** Where an edit overlay exists it is both what the UI shows and
  what an applied fix writes, so the view's `suggested` / `newValue` is the edit when present and
  the generated value otherwise, with `isEdited` saying which. This covers `meta-tags`
  (`editedSuggestion`) and `commerce-product-catalog-enrichment` (`editedNewValue`).
- **Edits the app resolves travel beside the generated value.** Where the app, not the view,
  decides which text to show, the view carries both. `content-freshness` keeps
  `suggestedParagraph` as the AI rewrite and adds the operator's `isEdited`,
  `editedSuggestedParagraph`, `editedAt` and `editedBaseParagraph` (the AI rewrite the edit was
  made against, which the app compares with the current rewrite to tell when a re-scan made the
  edit stale, so it travels too). `isEdited` follows the deploy rule (Mystique
  `manual_edit.edited_text`): it is true only when the stored flag is `true` and
  `editedSuggestedParagraph` is not blank, so a missing or non-boolean flag reads as `false`.
  Unlike `meta-tags`, there is no fallback to whether an edit exists, because the deploy path
  ignores an unflagged edit. When `isEdited` is false, a leftover `editedSuggestedParagraph`
  still travels and the consumer ignores it. An edit that is markup only has no visible text;
  detecting that stays the consumer's rule. `editedSuggestedParagraph` is an HTML fragment
  returned as stored: the view does not sanitize it, so a consumer must sanitize it before
  rendering it as HTML. `summarization` returns `summary` as the stored
  `summarizationText`, which a custom deploy overwrites with the deployed text, and adds the
  custom `deployText` (`summarizationDeployText`) and the `aiGeneratedText`
  (`aiGeneratedSummarizationText`) a revert restores. Its `isEdited` is the stored flag only:
  the flag also covers edits of the summary itself, as the legacy app reads it, so it is not
  derived from `deployText`. Folding the edit into the generated field, as above, would lose the
  stale check and the revert. Every per-suggestion text field is returned as stored and not
  sanitized by the view. New fields follow the naming their type already uses: `summarization`
  already renames its text fields (`title` to `section`, `summarizationText` to `summary`), so
  its edit texts are renamed too; `content-freshness` keeps the stored names
  (`suggestedParagraph`), so its edit fields keep theirs.
- **Transform rules outrank a shared sentence.** `headings` (`heading-order-invalid`) and `toc`
  store one generated sentence for every occurrence of a check, and the per-suggestion fix only
  in `transformRules`. The view reads the transform rule where the suggestion carries one and
  falls back to the stored recommendation otherwise; emitting the sentence alone made each row's
  guidance identical to every other row's. A `headings` transform rule whose heading has no text
  proposes an empty heading, so `suggested` is `''` there: the sentence would read as the
  heading's text. `headings` also carries the check's stored `checkTitle`, which the app shows on
  every suggestion.
- **Nested payloads are read where they are stored.** `content-freshness` records nest their
  fields under `data.opportunity` in snake case; the view mirrors them onto the flat names,
  including `days_since_update` and `product_link_already_present`, which every stored record
  carries and which decide the row's `staleness` and `productLink`. The row's `pageUpdatedAt` is
  computed, not record-carried: the primary suggestion's creation time less its stored days since
  update, as the app computes the "last updated" date it shows. It is the page's date, not the
  opportunity's (`opportunityUpdatedAt`).
- **What the app renders travels with the text form.** `toc` keeps `recommendedAction` (the
  proposed TOC as `# <text>` lines) and adds `entries`: each link's text, its in-page fragment
  (any other href is dropped) and its `toc-sub` sub-entry flag, so a consumer can render the
  links the stored tree holds. `summarization` carries the section's stored CSS `selector`, which
  the app links to the section through.
- **Formatting stays with the consumer.** `meta-tags` stores the multiple-H1 case as a
  JSON-encoded array in `current`; the view passes it through unparsed, because joining it into
  a display list is formatting rather than a value.

`generic-autofix-edge`, `semantic-value-visibility` and `multimedia-video` carry a code change:
the patch, the before/after pair, the rationale, and the selector and action it applies through.
They previously emitted per-suggestion state and nothing else, on a config flag that meant only
"emit no content fields", so a consumer had nothing to render at all: the patch section these
three share gates each suggestion on the patch value. Their display fallbacks for a missing
selector or action stay with the consumer.

`commerce-product-catalog-enrichment` has its own suggestion schema rather than sharing the
product-page one: a catalog suggestion stores `attribute`, `oldValue` and `newValue` and carries
no `productInfo` at all, so the product-page shape described none of its content.

Every page suggestion also carries `staleValidationVerdict`: the stale-suggestion validator's
stored `staleness_validation.verdict` (`valid`, `outdated` or `unable`), with surrounding
whitespace trimmed and otherwise passed through unvalidated, or `null` when the suggestion was
never validated or the stored verdict is not a non-blank string. Blank edit and deploy texts
read as `null` too. The app flags an edge-deployed suggestion whose verdict is `outdated`.

A page suggestion's `edgeStatus` is its full edge tier when it is in the `fixed` bucket. Outside
that bucket it is the stored edge tier only (`stale`, `last-mod-missing`, `live-stale` or
`live-last-mod-missing`, from `data.edgeOptimizeStatus`), or `null`. The audit worker stamps
`STALE` and `LAST_MOD_MISSING` on suggestions that were never deployed, and the app shows those
as "not served" warnings, so the view must carry them there too. The row's `edgeStatus` stays
`null` outside the `fixed` bucket, except for the summarization lock described below. While the
buckets are unknown (`buckets` is `null`, for example with `experiments-unavailable`), a
suggestion carries only its stored tier, the summarization lock, or `null`, never `deployed` or
`marked-fixed`. A terminal experiment record clears only the
`EXPERIMENT_IN_PROGRESS` marker, as the app's `applyTerminalExperimentStatus` does, so a stored
tier stays after an experiment completes or fails. The Prerender view does not follow this rule: its
`edgeStatus` stays `null` outside the `fixed` bucket.

Summarization adds one tier ahead of all the others: `experiment-in-progress`, in any bucket and
while the buckets are unknown, on a suggestion locked in a running experiment and on its row. A
locked suggestion must not be selected or redeployed. With the GA flag on, a suggestion in the
`fixed` bucket because of a running experiment now reports `experiment-in-progress` where it used
to report `marked-fixed`. Who is locked is described under "Experiment reconciliation matches the
client".

Response fields are additive: a release can add fields to a suggestion, and enum values such as
`edgeStatus` can gain new values (`experiment-in-progress` is one). A consumer must treat an unknown
value as opaque, not as an error or as one of the values it knows. The schemas are closed
(`additionalProperties: false`) to keep this server honest, so a consumer must not validate
responses against a pinned older copy of them.

### Generic Narrative specifics

- Load NEW, PENDING_VALIDATION, SKIPPED, FIXED (the default status set, `DEFAULT_SUGGESTION_STATUSES`); order by status tier in that same order, then by suggestion id inside each tier. Retain empty cards. Check ownership and deduplicate IDs across status reads.
- The response directly projects authorized inputs into `type`, `variant`, `opportunityId`, `asOf`, `opportunityUpdatedAt`, `opportunityStatus`, `summary`, `report`, and `rows`.
- Content summary metrics parse finite numeric strings/numbers or become null; stored zero is retained. Offsite variants without header metrics use an empty summary object.
- Report title/description use native locale fallback; guidance and suggestion Markdown are not localized by this endpoint. Only explicit guidance/narrative fields are projected.
- Rows contain real `id`/`suggestionId`, stored `status`, and string-or-null `suggestionValue`. No raw suggestion data, rank catalogs, header echo, or mutation machinery.
- The variant is classified from the stored title, which localization would rewrite, so the builder receives the unlocalized title explicitly.

## Ordering is part of the contract

The suggestion feed arrives from `Suggestion.allByOpportunityId` / `allByOpportunityIdAndStatus` in storage order, which is unordered in SQL terms and not stable across reads. Every family's row comparator is therefore **total**: identical data always serializes identically, and no comparator may tie-break on arrival order. Row order is not semantically meaningful (clients sort), but it must be stable, or the response is uncacheable and any row-order assertion is flaky.

The persisted suggestion id is the last criterion of every comparator, because it is the only value guaranteed unique within a list. Where a family has no domain criterion at all, the id is the whole order.

| Family | Order |
|---|---|
| Generic Narrative | status tier, then id |
| Competitor | relevance descending (nulls last), productLine-or-id by `localeCompare`, then id |
| Agentic Errors | total descending, then URL; `facets.userAgent` by hits descending, then URLs descending, then agent |
| Cited Platforms | priority, then stored rank (v2 variant only), then id |
| Robots Blocking | `robots.txt` line (nulls last), then id; `impactByAgent` by reach, then agent |
| Wikipedia | priority, then id |
| Info Gain | infogain score descending over the **stored** list, which is not feed-ordered |
| Page Suggestions | the type's row criterion (headings tier, pinned-first, bucket), then the group key; nested suggestions by item priority, then id |
| Prerender | row class (domain, path, page), traffic descending (nulls last), then URL or path pattern; segments by path score, then pattern |

`test/support/opportunity-view/order-stability.test.js` holds this: it rebuilds all nine families from the committed production fixtures under three deterministic feed permutations and requires byte-identical output. Removing any one of the tie-breaks above makes it fail, which is how it was verified.

## Stored source states

Each source resolves to `ok`, `unavailable`, or `not-authorized`, and a denied source is never read. Only four of the 29 types read any stored source: `prerender` (edge-deployed URLs, deployed-prerender URLs, scrape status, geo experiments), `summarization` (citations sheet, geo experiments) and the two commerce types (commerce config). The citations sheet is also `unavailable`, always and without any read, for the sites whose brand-presence sheets are served from Postgres (the LLMO data route answers 403 for them): `citations` is `null` on every row, `facets` is omitted and `citations-unavailable` is warned.

**A denial fails the view closed; an outage degrades it.**

| Situation | Result |
|---|---|
| Any source `not-authorized` | 403 |
| Any source `unavailable` | partial 200 with its warning code: the fields only that source can supply are `null`; Prerender's geo experiments are the exception, and its rows fall back to their stored markers |
| Agentic hits (live traffic) denied or failed | partial 200, warning code, null traffic |
| Source rejects the query (`status: 400`) | 400 |
| The feed's own authorization DENIES the caller | 403 |
| A requested scope cannot be resolved (`scopedBy`) | bodyless 503 |
| Suggestion feed read, or an unresolvable authorization check | bodyless 503 |
| The projection itself throws | bodyless 500 |

The asymmetry is deliberate. Every denial a source can report comes from site access, the product entitlement, or the caller's own capability on that source's route, so it is an answer about the caller rather than about the data, and a 200 skeleton would weaken it. An outage is not an answer about the caller at all, and each builder already models it: it nulls the dependent fields and emits a distinct code, never a fabricated `0`, except that Prerender classifies its rows from their stored markers when the experiment records are down. That is also what the UI does today, since it fetches these sources separately and renders the page without them (a failed experiments list is an empty one there, and the stored markers decide).

Consequences worth knowing:

- Every warning code is `<subject>-<reason>`, where the subject names the **affected data** and not the internal source variable, and the same source carries the same subject in every family. Live traffic is `traffic-*` in Prerender exactly as in the page families. Prerender's other four are `edge-deployment-*`, `prerender-deployment-*`, `scrape-status-*` and `experiments-*`.
- A source that can only be denied has no `-not-authorized` warning code, and the published enums do not advertise one. Agentic hits (`traffic`) keep both codes, because they are loaded after the denial check.
- A 503 carries `x-opportunity-view-failure`, either `input-unavailable` (an opportunity or feed read failed: retry) or `scope-unavailable` (the source that resolves a requested scope is down: retrying the same scoped request will not help until configuration returns). The body stays empty either way, so the header names a class of failure and never a source, message or id. Only those two values are emitted: the handler passes the value through an allowlist, and a test compares that allowlist against the published enum in both directions. Browser JavaScript cannot read the header cross-origin unless the edge lists it in `Access-Control-Expose-Headers`, which is Fastly VCL rather than this service and does not include it today, so a browser client sees the status and an empty body only.
- A 503 means an input read failed and a retry can help. A 500 means the projection threw, which it can only do on an unexpected producer shape, so the same request returns the same throw: retrying is pointless and the log line carries the site, opportunity, type and error.
- **A source that decides which rows EXIST cannot degrade.** `family.scopedBy` maps a query parameter to the source that resolves it (today: `storeView` to the commerce config). Asked for that scope with the source down, there is no row set to compute, and emitting the empty one reports `rows: []` with zero counts that read as "nothing to fix" while being derived entirely from a failed source. That narrow case fails closed; the same type's unscoped view still degrades. This also answers whether `summary` may be partly null in that situation: it may not, because a scoped summary of an unknown row set has no truthful value at all.
- Bucket memberships and deployment state stay nullable and must be read as unknown, never as "not deployed". Prerender's experiment records are not among the sources that null them: while `experiments-unavailable` is present a Prerender row's experiment state may be missing, so a row listed as Current may be in an experiment.
- `POST /sites/{siteId}/agentic-traffic/hits-by-urls` requires `site:read`, including for S2S consumers, and is available to read-only admins through the read fast-path. Site/organization authorization and LLMO entitlement checks still apply. A consumer lacking access to this optional source receives a view with `traffic-not-authorized` and null traffic rather than a failed view. `test/support/opportunity-view/source-routes.test.js` holds every source route to one of the two maps, so a rename cannot silently turn into "nothing to check".
- A caller with no single tenant id (an S2S or admin identity) cannot resolve the summarization GA flag, so that source reports an outage and the view returns 200 with `experiments-unavailable` rather than failing. Before the degrade policy it was a 503, which made summarization unreadable for those callers. That is now the ONLY reason it degrades: the flag context also needs the site's organization id, and the handler did not pass one, so for a while every summarization view reported `experiments-unavailable` whoever asked. The source reads the id from the site entity it already receives rather than relying on the handler to copy it across.
- **Summarization reads the experiment records with the GA flag off as well**, to decide which suggestions are locked (see "Experiment reconciliation matches the client"). With the flag off a read failure fails open: the lock falls back to the stored markers, the buckets stay evaluable and `experiments-unavailable` is warned. A denial still fails the view closed, so a tenant caller that the `GET /sites/{siteId}/geo-experiments` route denies now receives 403 for a summarization view with the flag off too, where it used to receive 200. A caller with no single tenant id is not affected: the flag lookup fails before the records are read, so it still receives 200 with `experiments-unavailable`, as above.
- **Prerender reads the site's experiments unconditionally**, with no rollout flag and so no flag context: the app lists the experiments of every prerender opportunity, and a service-to-service caller, which carries no tenant, reads them like any other caller. A read failure fails open: the experiment sets are empty, the rows reconcile by their stored markers alone, the view answers 200 and `experiments-unavailable` stays in `warnings`. A denial fails the view closed, as it does for every stored source. The records come from `GET /sites/{siteId}/geo-experiments`, so a caller that route denies (site access, FACS `llmo/can_view`, or, for a service-to-service caller, a missing `site:read`) receives 403 for the Prerender view, where the app renders without experiments.

Denials are classified by error TYPE, not by message. `AccessControlUtil.validateEntitlement` throws `UnauthorizedProductError` for an unauthorized tier, and `EntitlementDenialError` for a missing entitlement, a missing site enrollment, an unset tier, or a human FREE_TRIAL caller without a trial identity. Missing trial identity now fails the view closed with 403 in every mode, including summary and summary search; it no longer degrades to a partial 200 as a generic lookup failure. An entitled non-admin with a valid trial identity is admitted. S2S consumers still require the organization entitlement but not a personal trial profile. An earlier version of this endpoint matched two denial MESSAGES instead, which silently misclassified the unset-tier case as an outage. The match is on the error `name` rather than `instanceof`, because both classes set it in their constructor for exactly this purpose and it survives a duplicated module graph (the deploy bundle, esmock in tests) where `instanceof` stops matching.

### Experiment reconciliation matches the client

Experiment reconciliation, for Prerender and for Summarization's buckets, puts the experiment
RECORDS above the stored `EXPERIMENT_IN_PROGRESS` marker: an in-progress record first, then a
terminal record (which clears the marker, makes a completed experiment `FIXED`, and returns a
failed or cancelled one to its prior state), and only then the marker, for the case no record
mentions the suggestion at all. An id with an in-progress record is removed from the terminal sets,
so a fresh redeploy wins over an older terminal record.

`project-elmo-ui` does the same. It applies `applyTerminalExperimentStatus` to every fetched
suggestion before its tab classifier runs, and that function strips the marker for a completed and
for a failed or cancelled experiment alike (`utils/experimentUtils.ts:213-227`).
`isSuggestionInExperiment` is itself marker-first (`:88-95`) but only ever sees reconciled
suggestions. Prerender is not behind the GA flag, because the app fetches the experiments of a
prerender opportunity unconditionally. Its reconciled status feeds the table predicate (a row in an
experiment is Fixed), the tab `buckets`, the emitted `status` and `edgeStatus`; the header figures,
`visibility` and `deployed` are computed before reconciliation, as in the app. Path rows and
`report.segments` aggregate the rows as stored, where the app builds its path rows from the
reconciled rows: a page that a completed experiment turns `FIXED` counts toward its path row as
the page is stored.

Summarization separates the LOCK from the re-classification. With the GA flag on, the records
re-classify as above and a suggestion in a running experiment is also locked. With the flag off,
nothing is re-classified (no `FIXED`, no bucket change), but the records still decide the lock: a
suggestion is locked when an in-progress record names it, or when it carries the marker and no
terminal record names it. When the records are unknown (the source failed, or with the flag off
they could not be read) the stored marker alone decides. The lock is emitted as `edgeStatus:
"experiment-in-progress"`. An "in-progress record" is any record whose status is not `COMPLETED`,
`FAILED` or `CANCELLED`, so a non-terminal status such as `GENERATING_BASELINE` locks too. This
matches the app, whose `mapApiStatusToUI` maps every other status to in progress.

This deliberately differs from the app with only `FT_LLMO-5055_1` on, in both directions. That app
fetches no experiment list, so it locks by the marker alone: it keeps locking suggestions whose
experiment already ended, and it does not lock a suggestion that an in-progress record names but
that carries no marker. The view decides by the records, as described above, which is what the
app does once it fetches the list (GA, or `FT_LLMO-5055_2`).

Every Prerender row class (domain, path, page) carries `buckets`, and `summary.buckets` is the
tally of those memberships over all three classes, so it equals the tab badges of the app's table.
The app's one extra rule, that its Fixed tab shows only the domain row while the domain-wide
deployment is live, is a client filter over the emitted rows and `isDomainWideDeployed`.

### Six places the read model is deliberately stricter than the client

The opposite case to the pinned quirks below: here the client's own behaviour is the defect, and
reproducing it would carry a wrong number into a new contract. Recorded so a parity comparison
does not read these as gaps.

- **An unmeasured prerender segment scores 0, not 100.** `visibility()` returns 100 only through
  the deployed/covered gate and otherwise `0` when `wordCountAfter` is absent. The UI's segment
  panel, on the fallback path it takes when a path pattern has no usable prefix, checks neither
  deployed nor covered and defaults to `100`, which paints a page with no measured content as the
  healthiest tier in the heatmap.
- **Duplicate suggestions resolve by id, not by arrival.** On an exact `updatedAt` tie the view
  keeps the lexicographically smaller id; the UI keeps whichever the feed happened to return
  first. Storage order is not stable across reads, so the UI's rule can return different content
  for the same stored data.
- **A blocked-agent share is that agent's own.** `llm-blocked` counts the distinct URLs blocked
  for each agent and divides by the processed total as an exact fraction. The UI gives every
  agent the suggestion's whole pair count and divides by a total that is zero when unknown, so
  the same data reads higher there, per agent.
- **A peer average needs every peer.** Wikipedia's competitor word-count average is null when
  any peer lacks the value; the UI pads the missing ones with zero and averages anyway, which
  understates the peers it does have.
- **Relevance ordering separates null from a negative finite value.** The UI's comparator treats
  them alike through an old sentinel; the view orders a missing relevance after a measured one.
- **A metric whose source is gone reads null, not a number computed without it.** Prerender's
  `avgLlmVisibilityScore`, `scrapingErrorRateHigh` and `report.optimizedUrls` all need the
  prerender status source: the optimized pages and the at-edge paths come from it and each
  contributes 100 to the average, so computing the average without it understates it rather than
  approximating it. The UI's hooks fail open to an empty result and always publish a number, so
  the same site reads as partially optimized there and as unknown here. `estimatedContentGain`
  is gated the same way on the two deployed-URL sources. A consumer separates "no data yet" from
  "source down" by the warning: null with no warning is a site with nothing measured yet.

### One place the view carries more than the app shows

- **Embedded Wikipedia rows carry a `suggestionValue` the app does not show.** When the feed is
  empty the view serves the stored report's own embedded recommendations
  (`recommendationSource: "embedded"`, null `suggestionId`). Each such row carries the report copy's
  `suggestionValue` when it holds a string and `null` otherwise. The app builds its embedded rows
  from the recommendation fields only (`title`, `description`, `whyMatters`, `expectedResult`,
  `dataSources`, `priority`, `priorityNote`; `WikipediaAnalysisOpportunity.tsx:201-209`), so the
  markdown body it falls back to is empty there. A client that mirrors the app ignores
  `suggestionValue` on a row whose `suggestionId` is null.

### Three pinned quirks that look like bugs

Each was verified against the `project-elmo-ui` sources this endpoint replaces, and each is kept
deliberately. Changing one would change customer-visible numbers, so they belong here rather
than in a comment someone can delete.

- **Prerender treats a measured live traffic of `0` as missing** and substitutes the stored
  producer total (`prerender.js`: `totalTraffic || row.agenticTraffic`, and the same in the path
  aggregate). That reads against the numeric rule above, and it matches the UI exactly
  (`PrerenderOpportunitySection.tsx` does `> 0 ? live : backend`). A real zero and an absent total
  are not distinguishable in the UI's own behaviour, so the read model reproduces the behaviour
  rather than inventing a better one.
- **The citations lookup is keyed on normalized URLs but read with raw ones.** `citationsMap` keys
  by `normalizeSourceUrl` (adds `www.`, strips the query), while the builder looks up by the raw
  stored suggestion URL, so a site whose suggestions are stored without `www.` reads zero
  citations. The UI has the identical mismatch (`parseSourcesUrls` keys by `normalizeUrl`,
  `SummarizationOpportunitySection.tsx` looks up by `suggestion.data.url`). It is pinned parity,
  not an endorsement: unlike the prerender overlays there is no adapter-side join here, and adding
  one is the obvious fix once someone owns the behaviour change upstream.
- **Agentic per-agent hits credit every agent of a week with the whole week**
  (`agentic-errors.js`, `facets.userAgent[].hits`, LLMO-8466). The producer stores one hit count
  per URL and week and the list of agents seen that week, not a split. The app's "Hits by LLM
  agents" card (`AgenticTrafficOpportunity.tsx`, `AgentDistribution.tsx`) credits each listed agent
  with the whole count and shows each agent's share of the sum, so two agents of one week read
  equal and the agents' hits can add up to more than the page's total. The view emits the same
  value, over the same rows: the category, country and period selection with both agent filters
  ignored, read over the visible weeks. `urls` beside it is exact. On 2026-10-23, 1,752 of 2,165
  active error-page opportunities in production had a week with more than one agent, and no entry
  stored a per-agent split. The decision owner chose parity over a corrected value: when the
  producer stores a split, the fix goes here once, and the app and the ABV MCP change together.
  The app's free-text search also narrows its card; search stays client-side, so the view's card
  ignores it. Duplicate URLs of one path are merged before the tally, as the app's
  `mergeDuplicateUrlRows` does: a week's hits are summed and its agents unioned, so each agent of a
  merged week is credited the merged count. If the producer ever stores a per-agent split, `hits`
  changes meaning in place (to the exact split), with no new field: a visible value change for every
  consumer, announced as a contract change.

## Decisions the review asked about

**Which product governs the route.** LLMO, only. The route is declared in the LLMO FACS map and
nowhere else, so an ASO or ACO caller cannot reach it at all. Several families serve types that
originated in ASO (`hreflang`, `canonical`, `backlinks-analysis`, `prerender`, the page types),
because an LLMO-enrolled site has those opportunities too; serving them here is not a claim on the
ASO product. If ASO is ever added, the route has to go through `asoOpportunityComposite` like its
siblings, which is what gives ASO per-opportunity-type scoping. LLMO declares no composite
resource, so there is no per-type scoping on this route today: anyone who can view the site can
view any of its opportunity views. That is the same scoping the LLMO routes this endpoint replaces
have.

**Response size, with no pagination.** Nothing is truncated, by contract, so the ceiling is whatever
the data is. On the committed production fixtures a page-suggestion view runs about 0.5 KiB per row,
agentic about 0.4, prerender about 1.1, and Cited Platforms about 16, because its rows carry
per-platform analysis prose. Every response goes through the shared `compressResponse` wrapper
(`src/index.js`), and the handler logs `responseBytes` per request, so the real distribution is
observable rather than guessed. If a response exceeds what the platform will carry the request
fails; it is never silently trimmed.

Prerender reached that limit first, as predicted (LLMO-8459). Measured in production on 2026-10-15:

- `compressResponse` compresses inside the Lambda, so the 6 MB Lambda response limit applies to the
  compressed body. A view of about 19 MB raw and 3 MB gzip still answers 200.
- Three of the five largest `isElmo` prerender opportunities sampled (about 9,000 to 26,000
  suggestions each) answered 413 with
  `x-error: Response payload size exceeded maximum allowed payload size (6000000 bytes)`.
- The two that answered took 9 to 14 s for about 12,000 to 19,000 rows, at 2.8 to 3.1 MB gzip.
- On the largest sample that answered, `aiSummary` was 45% of the JSON and 56% of the gzip size.
  Without it, the rows compressed to 1.24 MB instead of 2.82 MB. A page row without it is about
  570 bytes. The summary length was median 213 characters, p90 1,244 and max 2,804.
- Every row was in the `current` bucket, so a tab or bucket filter alone would not help.

The fix for now is `excludeAiSummary` plus the per-suggestion read path (see "Prerender:
`excludeAiSummary`"). A client that sends the flag gets these views under the limit. A client that
does not send it still gets 413 on the largest views; that is accepted, because the default response
does not change.

Pagination is the general fix, and it would arrive as an opt-in parameter, because the full set is
the current contract and a client that does not ask for pages must keep getting all of them. Phase 5
of RFC #109, Leg 3 (LLMO-8464) did not need it: `excludeAiSummary` keeps the largest views under the
limit, and the one consumer need that read every summary, the UI's free-text search, is served by
`mode=ai-summary-matches` (see "Prerender: modes"). It is not a quick add-on, for three reasons:

- `summary.buckets`, the global high-impact ceiling, `report` and `segments` are computed over all
  rows, so each page request would still read every suggestion and source.
- Rows sort by live traffic, which changes between calls, so an offset or keyset cursor can skip or
  repeat rows unless the server keeps a snapshot.
- The UI needs every row today for tabs, search, sort, the top-100 high-impact selection and CSV
  export. With pagination either the UI fetches every page, or the server takes over those
  operations.

**Whether a failure is worth retrying.** 503 yes, 500 no, and the two are now distinct (see the
table above). There is no `Retry-After`: the failures behind a 503 are an opportunity read, a feed
read or its authorization check, or the stored source that resolves a requested scope (an outage of
any other stored source is a partial 200, not a 503), and nothing here knows how long any of them
will take to recover, so a number would be invented. Clients should back off on their own.

## Opportunity index

```http
GET /org/{spaceCatId}/brands/all/opportunity-views?siteId=<site uuid>
GET /org/{spaceCatId}/brands/{brandId}/opportunity-views?siteId=<site uuid>
```

Which opportunities does this brand or organization have right now, and which of them can I open a view for. By default (records mode) the index returns **rows from opportunity records, not the cards of the Opportunities page** (`?mode=cards` returns the cards, see "Card mode"): one row per eligible record, without the `data`, `guidance` or `description` blobs, in the shape `{ scope, rows, warnings? }`. A row links to its view through `siteId` and `id` (`GET /sites/{siteId}/opportunity-views/{id}`) and says whether that view exists in `hasView`. `tags` is the record's stored tags in stored order, string entries only, neither trimmed, re-cased nor de-duplicated, for client-side classification: the app puts a record in its social or earned list by type or by a `social` or `earned` tag (`hasTag`, case-insensitive and trimmed, in `project-elmo-ui` @`b68134b55`), and records mode does not classify. Every row carries the `isElmo` tag, by eligibility. The executable schemas are `LeanOpportunityIndex*` in `../openapi/schemas.yaml`; the examples are `opportunity-index-*`.

Served by `getIndex`, exported by `OpportunityViewController` (`src/controllers/opportunity-view-index.js` builds it), with the pure part in `src/support/opportunity-view/index-builder.js`, the I/O in `index-sources.js` and the brand-to-site matcher in `brand-sites.js`. Both route entries are registered, the static `all` entry **first** in `src/routes/index.js`, `required-capabilities.js` and the LLMO map of `facs-capabilities.js`: every resolver takes the first matching key, and a `:brandId` entry placed first would hand the FACS resolver `all` as a brand resource id. The index is LLMO-only (`brand:read`, FACS `llmo/can_view`) and, like the view, applies no product-tier filtering and reads no suggestion grants.

**Authorization** of the organization is the raw organization routes': `Organization.findById` (404) and `hasAccess(org, '', 'LLMO')` (403); the route capabilities are theirs too (`brand:read`, FACS `llmo/can_view`). Brand site scoping is not: the raw `brands/:brandId/opportunities` route reads the brand's stored site ids and the opportunities' brand scope, while the index resolves the brand's URLs to sites as the app does (see Scope), falling back as described there. A failure of that access check is a 400, never a 503, as on the raw routes: a non-admin caller without `x-product: LLMO` (`UnauthorizedProductError`) and an organization without a valid LLMO entitlement (`EntitlementDenialError`) get the check's own message, and any other throw gets a fixed message and is logged. Both routes are scoped to the organization sites the caller may view under FACS, read once per request: every organization site for a caller FACS does not narrow, and only the FACS-viewable ones for a resource-scoped caller, who is refused (403) a `siteId` outside that scope. `all` applies nothing beyond FACS (no entitlement, enrollment or LLMO-configuration filter). A specific brand matches only the sites the caller may see (entitled, enrolled, FACS-visible and configured for LLMO), as the UI does; an administrator is not filtered by entitlement or enrollment, as the UI's administrator site list is not, and FACS never narrows an administrator: `facsWrapper` passes administrators through without setting the FACS attributes, and `resolveViewableSiteIds` answers `null` for a request that carries none (`test/support/facs-site-visibility.test.js` pins both). The two routes reach FACS differently. `facsWrapper` cannot resolve a brand for `all`, so it defers that route to the controller with `attributes.facs` set. A brand route names its resource, so the wrapper admits a caller on their state-layer grant for that brand and sets no marker, and a caller holding one brand's grant would look unrestricted. The brand scope therefore calls `resolveViewableSiteIds(context, organization, { routeNamesResource: true })`, which rebuilds the marker for a caller the wrapper evaluated and whose JWT carries no org-wide `llmo/can_view`; every other caller stays unnarrowed. The rebuild (`isLlmoFacsEnforced` in `src/support/facs-site-visibility.js`) mirrors every bypass of the wrapper: an internal identity (administrator, S2S administrator or consumer, read-only administrator, legacy or scoped API key), a direct IMS session without FACS claims, an internal Adobe org, a product missing from a non-empty `FACS_ONBOARDED_PRODUCTS`, and the LLMO FACS flag off for the caller's IMS org (a retired flag enforces universally). It fails closed on a LaunchDarkly failure: the mirror initializes the repository's LaunchDarkly client before it reads the flag, so an SDK that cannot initialize makes the route answer 503 `scope-unavailable` instead of reading as "flag off" and leaving the caller unnarrowed, as the wrapper's own client answers 503 for the same outage. The mirror is interim: it exists only because `facsWrapper` sets no `attributes.facs` on a request it evaluated and admitted on a state-layer grant. Once the shared wrapper sets that marker on every evaluated admit, `resolveViewableSiteIds` works unchanged and the mirror and `routeNamesResource` can be deleted; the two `SENTINEL` tests in `test/controllers/llmo/opportunities-facs.test.js` (no marker on a brand-grant admit) fail the day the wrapper does. That file pins both routes through the real `facsWrapper`, including a table of caller kinds that must be shown the same sites on `brands/all` (marker set by the wrapper) and on a brand that matches no site (marker rebuilt by the mirror). The raw org-wide routes (`brands/all/opportunities`, `opportunities/count`) narrow to the same FACS-viewable sites as `all-brands` (see `docs/llmo-brandalf-apis/opportunities-api.md`). The count RPC adds no authorization surface: only the ids of rows already shown are ever sent to it, never a value from the request. The page filter (see "Page filter") does add one: it answers about suggestion contents (which pages of a site have live suggestions), so before it reads it asks the suggestions route's own scope for every opportunity it reads, as the single view does (`assertSuggestionFeedScope`: the S2S capability `suggestion:read`, then FACS on `GET /sites/:siteId/opportunities/:opportunityId/suggestions`). A refusal for any of them is 403 `Opportunity index suggestion access denied`, with no suggestion read; a check that fails for another reason is `page-suggestions-unavailable`. It reads suggestions only of cards already built for the scope, and `pageUrl` is compared in memory, never sent to the database.

**Query.** Three keys. `siteId` (one UUID, must be in the scope, else 403). `mode`: `records` (the default, everything above and below except "Card mode") or `cards` (see "Card mode"). `pageUrl`: the page filter of card mode on one site (see "Page filter"); it requires `mode=cards` and `siteId`, and is an absolute `http(s)` URL of at most 2048 characters, without control characters and without a user name or password (credentials do not belong in a query string or an access log). The page URL travels in the request URL, its own query string included, and so reaches access logs: clients must not send a page URL that carries a secret (a token or signed parameters). Any other key (`locale` and the raw routes' `site_id` alias included), a repeated or blank value, a non-UUID `siteId` or another `mode` is 400 `Invalid opportunity index parameter: <name>`. There is no pagination, search or sort parameter; consumers size their own pages.

### Eligibility

Records mode keeps the rule set it shipped with, from the UI revision `project-elmo-ui` @`26290d2e7` (Opportunities page: `hooks/useNewOpportunities.ts`, `utils/dataUtils.ts`, `types/opportunities.ts`), for compatibility: its consumers read it as is. The UI has gated `llm-content-gaps` behind `FT_LLMO-2275` since (#179); records mode still lists it, and card mode applies it. The constants of `index-builder.js` name the UI files they mirror; their line citations are at @`b68134b55`, and card mode follows the page at `CARD_UI_PIN` (see "Card mode"). A change to the page's rules is a change to card mode.

| Rule | Value |
|---|---|
| Status | `NEW`, `IN_PROGRESS` (filtered in the database; terminal rows are never transferred) |
| Tag | the exact `isElmo` tag on the server pre-filter (`isLlmoOpportunity`, the raw route's own predicate), re-tested case-insensitively and trimmed as the UI does. An untagged `prerender` or `llm-blocked` record is not a row |
| Type | an open set: every other tagged type is a row, stored as is, with `hasView: false` when the view has no family for it (`4xx`, `5xx`, `403` and unknown types) |
| Excluded types | `meta-tags` and `content-freshness`, whose rollout flags are off for almost every organization, and `offsite-competitor-analysis`, which the UI always hides. Records mode evaluates no flag |

### Scope

`brandSiteMatch` says how the scope was resolved. `all-brands`: every organization site the caller may view, whatever its entitlement, enrollment or LLMO configuration: all of them for a caller FACS does not narrow, and only the FACS-viewable ones for a resource-scoped caller. `matched`: the brand's URLs (its base URL, then its accepted URLs sorted by value) were each matched to a visible site by host and longest path prefix, one candidate per origin, as `contexts/BrandContext.tsx` does; the vectors in `test/fixtures/opportunity-view/brand-sites-vectors.json` were produced by running the UI functions (`generate-brand-sites-vectors.mjs`, in the same directory, reruns them against a checkout of the pinned revision). `none-fell-back-to-all`: the brand matched no visible site, so the whole organization as the caller may see it is in scope, which is what the UI shows and the same scope as `all-brands`: every site of the organization for a caller FACS does not narrow, and only the FACS-viewable sites of the organization for a resource-scoped caller (the fallback widens past entitlement, enrollment and the LLMO configuration, never past FACS). A caller whose only grant is on this brand is resource-scoped on this very route: the wrapper admits them on that grant, and the scope is then the sites of the brands they may view (a match outside them is dropped, and a brand with no match falls back to those sites, not to the organization). `?siteId=` is checked against the scope of the route, so a resource-scoped caller is refused (403) a site FACS withholds from them, on `all` and on the fallback alike. A brand that is no longer active still resolves.

### Active suggestions

`activeSuggestions` is the number of the opportunity's suggestions whose status is `NEW`, `IN_PROGRESS`, `PENDING_VALIDATION`, `APPROVED` or `ERROR` (the UI's active set; a positive allow-list, so `DEPLOYED`, `REJECTED`, `VERIFICATION_*` and `REVERTED` are never active). It comes from one data-service RPC, `rpc_opportunity_suggestion_counts`, called in chunks of at most 500 ids, and counts by opportunity and status only. It answers "does this opportunity hold live suggestions". It is **not** the card's "N issues" and **not** the view's `summary.buckets.current`, which also depends on deployment state: a prerender opportunity can report `buckets.current: 0` while thousands of its suggestions are `NEW`.

- **Zero-active hiding is for three types only**: a row of `llm-error-pages-404`, `llm-error-pages-403` or `llm-error-pages-5xx` whose count is exactly zero is not listed (the UI hides the card because it would open to a blank page). Every other type is listed whatever its count, including `0`.
- **`null` means unknown, never zero.** If the RPC fails for a chunk (any error, including `42501`, a timeout, a malformed answer, or a missing id in the answer), that chunk's rows carry `activeSuggestions: null`, none of them is hidden, and the response carries warning `suggestions-count-unavailable`. The RPC runs on the service's own credentials, so a failure says nothing about the caller and is never a 4xx or 5xx. Chunks that succeeded keep their numbers.

### Failures

Same policy as the view: a source that decides which rows exist cannot degrade. The site list, the brand lookup, the entitlement and enrollment reads and the FACS lookup (on both routes) answer a bodyless 503 (`x-opportunity-view-failure`: `input-unavailable` or `scope-unavailable`); an unknown organization or brand is 404; a site outside the scope is 403; a failed access check is 400 (see Authorization above). A 500, also bodyless and without the header, is a fault no retry clears: the projection threw on an unexpected producer shape, or a data-access collection the handler needs (`Organization`, `Site` or `Opportunity`) is missing. A site whose opportunity read fails degrades to a partial 200 with `scope.unavailableSiteIds` and warning `opportunities-unavailable`, unless every site failed (503). `warnings` holds only outage codes, in the order `opportunities-unavailable`, `suggestions-count-unavailable`, and is omitted when empty.

### Order

Rows follow the read order of the raw `brands/all/opportunities` feed: sites in the organization's site read order (`sites.updated_at` descending, so the order can change between calls), then within a site the stored order (status descending, so `IN_PROGRESS` before `NEW`, then `updated_at` and id descending). The builder never sorts.

### Card mode

`?mode=cards` answers the cards of the Opportunities page instead of the records: what a user sees on that page, in its order, so the UI, the ABV MCP and Ask Abby list the same cards (RFC project-elmo-ui#109, Decision 3). It is additive: the default response does not change. The design, the rule inventory (R1 to R19) and the approved deviations are in [`docs/specs/2026-10-16-llmo-8467-opportunity-index-card-rules.md`](../specs/2026-10-16-llmo-8467-opportunity-index-card-rules.md). The schemas are `LeanOpportunityIndexCards`, `LeanOpportunityIndexCardRow`, `LeanOpportunityIndexCard`, `LeanOpportunityIndexCardFigures` and `LeanOpportunityIndexTrial`; the examples are `opportunity-index-cards-*`.

**Pin and parity.** Card mode reproduces `project-elmo-ui` @`395073964` (`CARD_UI_PIN` in `index-builder.js`): the brand-aggregated page in production (not demo, not the single-site fallback), on the page's legacy read path. `test/fixtures/opportunity-view/card-rules-vectors.json` holds the expected cards, produced by running the UI's own code (its helpers, the list code of `useNewOpportunities` and the composition of the legacy path in `OpportunitiesDashboard` and `opportunityListCards`) over the generator's cases; `card-rules-vectors.test.js` holds the builder to them. **A change to a card rule in the UI requires the pin to move, the vectors to be regenerated and the builder to follow the diff.** In production the page renders from card mode itself (`opportunity-index: 'api'` in the UI's `OPPORTUNITY_READ_MODEL_ROLLOUT`, a code constant, not a runtime flag); its legacy path, which card mode reproduces, runs in demo and with the developer-host `?readModel=legacy` override. Moving the page back to the legacy path is a UI commit, so it goes through the same re-pin.

**Body.** `{ scope, rows, trial, warnings? }`. Each row is one card: the source record's fields, exactly as in records mode, plus `card`:

| Field | Value |
|---|---|
| `key` | unique: the record id, or `techgeo-llm-blocked` for the synthetic Robots card |
| `section` | `onsite`, `technical` (a card of the tech-geo or tech-seo list) or `offsite` (social or earned) |
| `list` | `content`, `tech-geo`, `tech-seo`, `social` or `earned`: the page's list the card comes from |
| `category` | the page's `determineCategoryTag` by tag or type (`tech-geo`, `tech-seo`, `social`, `earned`, `commerce`, `content`). It can differ from `section`: a content type tagged `tech-geo` is on-site |
| `tags` | the card's tags as the page shows them (`fixOpportunityTags`: the category added once, type words and a stray `content` dropped) |
| `displayType` | `social-community` / `earned-content` for a `generic-opportunity` in the social / earned list, else the stored type |
| `synthetic` | `llm-blocked` for the Robots card, else `null` |
| `thumbnail` | the card image: the record's `data.thumbnail`, normalized by the URL parser (surrounding spaces trimmed; spaces, quotes and angle brackets percent-encoded), when the result is an absolute `https:` URL without a user part, a valid RFC 3986 URI of at most 2048 characters; else `null` (a `data:` URI, another scheme, `https://a.com@b.com/`, a raw `|`, `{`, `[` or stray `%`, or a longer value reads as none). Always `null` on the synthetic Robots and prerender cards, which the page builds without `data`. Shown on every other card, technical included, as on the page |
| `figures` | `issues` (the length of `guidance.recommendations`, `0` included; `null` without that array; the one JSON path read as an array, small in production), `projectedTrafficLost` and `projectedTrafficValue` (the stored finite numbers, on on-site and off-site cards only). All `null` on the Robots and prerender cards |

`trial` is `{ tier, gatingSkipped }`: the routed organization's LLMO entitlement tier (`null` when it has none) and `FT_LLMO-3771` for it.

**Rules.** Over the feed of the scope (the records of records mode plus untagged `prerender` and `llm-blocked`, `NEW`/`IN_PROGRESS`):

- A record is valid when it carries `isElmo` (trimmed, case-insensitive) and its status is `NEW` or `IN_PROGRESS`.
- **Error pages:** only the newest record of each `llm-error-pages-*` type over the **whole scope** (all sites of the route, or only the `siteId` site) can be a card; newest is a strictly later `updatedAt`, so on a tie or an invalid date the first in feed order wins. That record is hidden when it has exactly 0 active suggestions; an unknown count never hides, and an older record never replaces it.
- **Lists:** tech-geo (valid tech-geo types, `llm-blocked` included, not `prerender`); tech-seo (valid tech-seo types; `meta-tags` only with `FT_LLMO-2717`); content (every other valid type that is not social or earned by type or tag; `content-freshness` only with `FT_LLMO-4911`, `llm-content-gaps` only with `FT_LLMO-2275`, `offsite-competitor-analysis` never: its flag does not exist); social and earned (by type or by a `social` / `earned` tag; never `prerender` or `llm-blocked`). A record in two lists is one card, from the first list in page order (approved deviation X1; the page renders it twice).
- **Meta-tags V2:** with more than one `meta-tags` record in tech-seo, one per site survives (the newest record whose data has `total_tags` or `tags_with_fixes`, else the newest), and the survivors move to the end of tech-seo. Read by JSON path, a key stored as JSON `null` counts as absent.
- **Robots card:** one per response, from the **first** `llm-blocked` record of the feed, tagged or not. A tagged `llm-blocked` record also has its own tech-geo card, so the page shows two (kept for parity, decided 2026-10-16).
- **Prerender cards:** one per site, from the first valid `prerender` record of the site, when it holds a suggestion in `NEW`, `PENDING_VALIDATION`, `APPROVED`, `IN_PROGRESS`, `FIXED` or `SKIPPED`, or its data says `scrapeForbidden: true`. An unknown count or unknown fields keep it (X3). The page also drops suggestions without `data.url`, which a status count cannot see; there were none in production on 2026-10-16.
- **Social and earned** come from records only: the page does not read the `brandpresence-*.json` files when it aggregates a brand, and neither does card mode.
- **Not here:** the trial lock (which types a trial user may open, the lock, "allowed first", admin preview: they depend on the client's selected site and user, X4), prerender figures (URLs affected and content gain need the suggestion content and the deployment files of each site, X5), titles by type and localization (clients localize by `type`), the sidebar count.

**Flags.** `FT_LLMO-2717`, `FT_LLMO-4911`, `FT_LLMO-2275` and `FT_LLMO-3771` are evaluated once per request, as the page does, with one LaunchDarkly multi-context: `environment` (`AWS_ENV`), `organization` (key and name the SpaceCat organization id, `identityProviderId` the **routed organization's** IMS org, not the caller's: Decision 1, X2) and a `site`: with `siteId`, the `siteId` site on every route (key the site id, name and `baseUrl` its base URL; none when it has no base URL), in place of a brand's primary site, as the page sends for a brand whose only site it is (LLMO-8677); without `siteId`, on a brand route whose brand has a primary site, that site (`baseSiteId`, with `baseUrl` as name and `baseUrl`), and on `brands/all` no site, as the page does on "All brands". So a per-site read can resolve a site-targeted flag differently from the page that shows the same site under its brand, whose `site` is the brand's primary site. For a user session the multi-context also carries a `viewer` (LLMO-8782): `{ key, identityProviderId }`, both the IMS org of the caller's session, read as the app reads it (the `ims_org_id` claim of a local no-login token, else the first LLMO tenant of the session token, as `<id>@AdobeOrg`). The app sends the same `viewer`, so one rule works on both. It is additive: `organization`, `site` and `environment` are unchanged, and a rule that does not read `viewer` resolves as before. A rule that reads it makes a card depend on who is looking, which is allowed only for internal pre-release access (the amendment to Decision 1, in the card-rules spec). A caller without a session org (an S2S consumer or administrator, an API key, a session without an LLMO tenant or with a malformed one) sends no `viewer`, so a rule on it does not match for that caller; the request never fails for it. The ABV MCP exchanges the user's IMS token at the same `/auth/login`, so for the same user and organization it sends the same `viewer` as the app. Their production targeting (checked 2026-10-16) uses only `organization.identityProviderId` and `site.baseUrl`; a rule on `entitlement` or a user attribute would not be reproducible here. On 2026-10-27 the LaunchDarkly project had no `viewer` kind, so no rule read it; a rule added on `viewer` is for internal pre-release access only. A flag LaunchDarkly cannot answer reads as off, as on the page, and the response says `flags-unavailable`. SpaceCat reads the production flag values in every environment.

**Scope and `siteId`.** The scope, its authorization and its failures are records mode's. With `siteId`, card mode reads only that site, as records mode does, and answers the page's cards for a brand whose only site is that site: the newest error page of each type is chosen within that site, the Robots card comes from that site's first `llm-blocked` record, and the flags get that site as the `site` context (in place of a brand's primary site). `scope.siteIds` is `[siteId]` and `scope.siteId` is `siteId`. This is not the page's site filter, which runs after composing over the whole brand: a client that wants the page's view of one site reads the route without `siteId` and keeps the cards whose `siteId` matches and whose `synthetic` is `null`, as the UI does in the browser (LLMO-8677). Every card comes from a record of the scope; the card fields, the counts, the flags and the entitlement are read only for that scope and never widen it.

**Degraded inputs, as the page behaves.** A site whose read fails is missing from the feed. If it held the newest record of an error-page type, an older record of another site becomes the newest and is listed, as on the page (the raw feed drops a failed site's records); the response says `opportunities-unavailable`. Under `card-fields-unavailable` no record reads as meta-tags V2, so with several meta-tags records the newest one per site is kept, the page's rule when no record is V2.

**Failures.** Everything card mode adds degrades, never 503: `card-fields-unavailable` (figures and `thumbnail` `null`, no card hidden on fields), `flags-unavailable`, `entitlement-unavailable` (`trial.tier` `null`), and `suggestions-count-unavailable` also for the prerender count. `warnings` is in the order `opportunities-unavailable`, `suggestions-count-unavailable`, `card-fields-unavailable`, `flags-unavailable`, `entitlement-unavailable`.

**Order.** Total, so one read of the data gives one order: section (`onsite`, `technical`, `offsite`); then the page's list order (content; tech-geo records, the Robots card, the prerender cards; tech-seo; social; earned); then the feed order made total: sites by `updatedAt` descending then id, and within a site `IN_PROGRESS` before `NEW`, `updatedAt` descending, id descending. The order still follows `sites.updated_at`, as the page does.

### Page filter

`?mode=cards&siteId=<site>&pageUrl=<absolute URL>` answers the cards of that site that have live suggestions about one page, so a client can show "the opportunities of this page" without reading every opportunity's suggestions. It is additive: without `pageUrl` nothing changes. Served by `src/support/opportunity-view/page-filter.js`, applied after `buildCardIndex`.

- **Not the URL index.** The `suggestion_urls` index behind `POST /sites/{siteId}/suggestions/by-urls` is filled by the producers and is not complete, so the filter reads the suggestions themselves.
- **Checkable cards.** Record cards (not the synthetic Robots card) whose type is in the page registry (`PAGE_REFERENCE_TYPES` in `page-suggestions.js`: the page-suggestions types and `info-gain`). The filter does not check any other card, although some (prerender, for example) do have page-level suggestions: such a card is counted in `page.uncheckableCards` and never listed under the filter, so an empty `rows` says nothing about it. Listing it with an "unknown" marker would mix cards the filter did not check into an answer about the page.
- **The read.** One keyset read of `suggestions` per checkable card's opportunity (`opportunity_id = x`, `id > after`, ordered by `id`), in the active set (`ACTIVE_SUGGESTION_STATUSES`, as `activeSuggestions` counts). For every type but one it selects the id, the opportunity and only the JSON paths that can name a page (`PAGE_URL_DATA_PATHS`: `data->url`, `data->pageUrl`, `data->opportunity->page_url`), as JSON and under their own names, so an empty, null or non-string value reaches the page rule as stored. A path read gives the same answer as the stored record for every rule that treats a missing key and a JSON null alike, meta-tags included. content-freshness (`WHOLE_DATA_PAGE_TYPES`) fills `url` from the nested page only when the key is missing, and only the stored record tells a missing key from a JSON null, so it is read with its whole `data` (at most 58 live suggestions on one site, production 2026-10-28). The path group is read first, then the whole-data group. A parity test runs every checkable type's stored shapes through both the read and the page rule. A card whose `activeSuggestions` is a known `0` is checked without a read; an unknown count is read. Pages of 1,000 rows are read until one comes back empty, so a server row cap cannot end the read early. One opportunity per keyset, not an `in` list over all of them. Postgres finds the rows by `idx_suggestions_opportunity_status` and sorts them on every page (5.9 ms per page for the largest checkable opportunity in production, 3,131 live, 2026-10-28). For an opportunity far larger than any the filter reads today, it walks the primary key in id order instead and discards the other opportunities' rows (dev, an opportunity of 35,840 suggestions: about 300 ms per 1,001-row page). No index is added for that today: if the `pageMs` log field grows in production, an `(opportunity_id, id)` index on `suggestions` (mysticat-data-service) is the fix, and this read already has the shape it serves as an ordered range scan (verified locally; an ordered read over several opportunities could not use it).
- **The page of a suggestion.** The page registry's rule (`pageReferenceOf` in `page-suggestions.js`): the page-suggestions view's own rule (`suggestionPageUrl`: the type's `urlFields` in order, after the meta-tags and content-freshness normalization, which read `data.opportunity.page_url`), and `data.url` for `info-gain`. A reference that is not http(s) once resolved (a stored `mailto:` or `javascript:` value) names no page. A relative reference is resolved against the card's `siteBaseURL`. A reference without a scheme whose first segment is the site's own host (`www.example.com/page` or `example.com/page`, with or without a leading `www`) names that host and is read as `https://` + reference: meta-tags stores many urls this way (53,607 of 958,293 live checkable suggestions in production, all naming their own site, 2026-10-28). Any other reference without a leading `/` stays relative. A suggestion that names no page (a topic-level FAQ stores an empty or `null` `url`) is about no page and is not counted. The view's own row filters (an excluded `checkType`, an empty edit) are not applied: the figure counts suggestions, as `activeSuggestions` does, not view rows.
- **Matching.** Every reference, stored or requested, absolute or relative, is first parsed by the WHATWG URL parser (a relative one against the card's `siteBaseURL`; an absolute one never depends on it, so a base URL that does not parse leaves only relative references without a key), so the same page gets the same key however it was written: percent-encoding (a space is `%20`, `café` is `caf%C3%A9`), an IDN host (punycode), a default port (`:443`, `:80`) and dot segments (`/a/../b`) are normalized alike. The fragment (`#section`) is dropped: it is never sent to a server, so it names no other page. An empty query (a bare `?`) is dropped, and so is one trailing slash of a path other than `/`, also before a query (`/a/?q=1` is `/a?q=1`). Two references then name the same page when `canonicalizeUrl` (spacecat-shared-utils) gives the same key: lower-cased, scheme dropped, a leading `www`/`www2`/... dropped; the host and the query are kept (`canonicalizeUrl` also drops a slash at the very end of a query value). The URL lookup routes (`suggestions/by-urls`) apply `canonicalizeUrl` to the raw string, without the URL parser first, so two spellings of one page that differ in percent-encoding, IDN host, default port, dot segments or fragment match here but not there. A reference that does not parse, or is not http(s) (a stored `mailto:` value), names no page. Every accepted `pageUrl` has a key (`readIndexQuery` checks it), so the filter never answers a confirmed empty list for a URL it cannot match. Each suggestion counts once. The page-suggestions view groups its rows by the stored URL, not by this key, so one card's count can span several view rows (`/sofa` and `/sofa/`, for example).
- **Answer.** `rows` keeps the matching cards in their card-mode order, each with `page: { activeSuggestions }` (at least 1). The body adds `page: { url, complete, checkedCards, uncheckableCards }`, where `url` is `pageUrl` as given. Counts are live reads of the suggestions at request time, not a snapshot. With `complete: false`, each `activeSuggestions` is a lower bound.
- **Authorization.** Before the read, the suggestions route's scope is asked for every opportunity to read (see Authorization above): a refusal is 403 with no read, and a check that fails for another reason, or does not answer within the time limit, is `page-suggestions-unavailable` with `page.complete: false`. A card counted at 0 is not read, so it needs no check.
- **Bounds and failures.** The read stops past 20,000 suggestions (`page-suggestions-too-many`; it asks for one row more, so exactly 20,000 is not reported as capped; about six times the largest site), or past 16 MB of JSON read (also `page-suggestions-too-many`, checked after each page; about 20 times the largest site's 0.78 MB), because rows alone do not bound memory when content-freshness rows carry their whole `data`, and at 10 seconds, after which the request in flight is cancelled and no further request starts; a timeout or any read error is `page-suggestions-unavailable`. Both keep the cards matched by the suggestions read before the read stopped, set `page.complete` to `false`, are appended after the other warnings, and are never a 503. The path group is read before the whole-data group, so a stopped read can miss whole types (content-freshness first), not only some suggestions. On a very large opportunity each keyset page can cost about 300 ms (see "The read"), so for a large read the 10 seconds, not the row cap, is the bound that applies first. `flags-unavailable` also sets `page.complete` to `false`, with no warning of its own: every flag then reads as off, so cards behind a flag (meta-tags, content-freshness) are missing and the answer cannot confirm that the page has none. Only `page.complete: true` with no row is a confirmed "no checked card has a live suggestion about this page". The failure log carries the site id, the number of cards to read, the rows read, the elapsed time and the step that failed (`phase`: `authorize` for the scope check, `read` for the suggestions read), never the page URL. A read answered with an error status (400 or above) fails even without an error object.
- **Sizing (production, read-only; rows and bytes 2026-10-28, timings 2026-10-27).** The largest site had 3,131 live suggestions of these types (6,864 sites) in at most 9 opportunities; the database read took 4 ms. Its path read is about 0.75 MB of JSON (p99 0.21 MB) and the largest content-freshness whole-data read about 0.59 MB; at most 0.78 MB in total for one site. Reading meta-tags with its whole data instead would have been about 14 MB for one site. Card mode on one site took at most 442 ms over seven days, inside the 30 s of the API gateway.
- **Logs.** The card-mode log line adds `pageCards`, `pageCardsBefore`, `pageChecked`, `pageUncheckable`, `pageRowsRead`, `pageBytes`, `pageComplete` and `pageMs`; the page URL itself is never logged.

## Anti-bloat constraints

Build the lean body directly. Do not construct the old envelope and strip it afterward. Do not import the old registry, envelope, cursor, hashing, count funnels, compatibility manifest, source descriptors, or action catalogs into the new path.

Reuse native authorization, source clients, and justified pure domain functions only. A small direct handler and family builder are sufficient for the first slice. Do not introduce a generic definition engine, loader framework, future-family placeholders, or dependency solely because a prior implementation had it.

Keep semantic fixtures; assertions whose only purpose is a wire shape carry no meaning. General Opportunity and Suggestion APIs are untouched by this endpoint.

## Validation gates

Do not advance a family or cut over its consumer until its applicable gates pass:

1. Schema-valid complete body and examples, with explicit per-type field allowlists.
2. Actual native-wrapper authorization tests plus local HTTP membership/ownership tests; distinguish what each proves.
3. Off-status and foreign-owner IDs/URLs absent from rows and derived fields; stored content feed-invariant; no source backfill and no write of any kind.
4. Malformed queries, required input failures, optional source denial without reads, nullable unknown classifications, and healthy-empty input are distinct.
5. Numeric-zero/null, localization fallback, safe links, ordinal identity, mixed-state target subsets, selected ranking/cap/order, and export dataset/columns fixtures.
6. Representative complete responses measured through real transport with the existing compression wrapper, negotiated and identity; no silent truncation. Log bytes, not customer payloads or private source data.
7. Affected unit/route/controller/schema suites, thin native PostgreSQL HTTP tests, lint, type checks, OpenAPI lint/build, and bundle checks where appropriate. Required failures are corrected before the next phase.

The Agentic producer gates are **confirmed** against real data rather than assumed: period ids arrive as `w{WW}-{YYYY}` and normalize to `YYYY-Www`; `avg_ttfb_ms` is milliseconds carrying the producer's two decimals, so the field is not an integer; and a `"0.0"` from that SQL is a genuine measured zero, not a missing-value sentinel.

Publication, runtime-source checks, and consumer/deployment cutover are not implied by local validation.
