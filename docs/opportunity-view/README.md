# Opportunity View API

The read model behind the opportunity screens. One route serves every opportunity type:

```
GET /sites/{siteId}/opportunity-views/{opportunityId}
```

The body is discriminated by the raw opportunity type and carries only the slots that mean
something for it: `{ type, variant?, opportunityId, asOf, opportunityUpdatedAt, opportunityStatus,
summary, report?, rows?, facets?, warnings? }`. No envelope, no pagination, no `schemaVersion`. 29 types across 9 families, gated by
`llmo/can_view` and requiring `opportunity:read` (plus `suggestion:read` for every family that
projects rows). It is LLMO-only: the route is absent from the ASO and ACO capability maps, and
carries no product-tier filtering of any kind.

**Large prerender views.** The largest prerender views exceed the 6 MB Lambda response limit and
answer 413. Send `?excludeAiSummary=true` to leave the heavy `aiSummary` field out of the page rows,
and read it per row from the native suggestion route when needed. See "Prerender:
`excludeAiSummary`" and "Response size" in [`CONTRACT.md`](CONTRACT.md). Prerender's `mode`
selects a lighter body: `summary` (a list card's figures, no traffic read) or `ai-summary-matches`
with `aiSummaryContains` (the page rows whose summary contains a text). See "Prerender: modes".

Its collection sibling is the **opportunity index**, one row per eligible LLMO opportunity of an
organization or brand, flagged with whether a view exists and with its active-suggestion count:

```
GET /org/{spaceCatId}/brands/all/opportunity-views
GET /org/{spaceCatId}/brands/{brandId}/opportunity-views
```

See "Opportunity index" in [`CONTRACT.md`](CONTRACT.md) for the contract and
"The opportunity index" below for where it lives.

**If you are working on an ABV/LLMO opportunity surface, this is where its view lives.** The
projection used to be re-derived in each client; it is now server-side, so add or change it here
rather than in a consumer.

| Where | What |
|---|---|
| [`CONTRACT.md`](CONTRACT.md) | The contract: body shape, families and their status sets, authorization, source states, numeric and identity semantics, validation gates. The authority on what the endpoint returns. |
| [`../openapi/`](../openapi) | The executable contract: `schemas.yaml` holds the `LeanOpportunity*` components, `examples.yaml` their examples, `opportunity-view-api.yaml` the path item. |
| `src/support/opportunity-view/` | The nine pure builders, plus `sources.js` (stored-source adapters), `parameters.js` (query layer) and `utils.js`. |
| `src/controllers/opportunity-view.js` | The controller: `getView` and the `VIEW_FAMILIES` dispatch table. It owns this one route and nothing else, so the CRUD controller in `opportunities.js` stays independent of it. |
| `test/support/opportunity-view/` | Unit tests, one file per builder, plus two cross-family guards. |
| `test/controllers/opportunity-view*.test.js` | Controller tests: narrative, competitor, and the all-family dispatch suite. |
| `test/it/postgres/opportunity-view.test.js` | Integration entry point; suites under `test/it/shared/tests/opportunity-view*.js`. |

Every builder validates its output against the frozen `LeanOpportunity*` schemas, so the prose
contract and the code cannot drift apart silently.

## The opportunity index

| Where | What |
|---|---|
| `src/controllers/opportunity-view-index.js` | `createIndexHandler`: validates, authorizes, loads, builds, responds. Exported as `getIndex` by `OpportunityViewController`, so no controller joins the positional wiring of `getRouteHandlers`. |
| `src/support/opportunity-view/index-builder.js` | The pure part. Records mode: eligibility constants (each names the UI file it mirrors and the pinned revision), `validElmo`, `selectIndexRows`, `buildOpportunityIndex`. Card mode: `orderCardFeed`, `cardCandidates`, `buildCardIndex` and the page's helpers (`determineCategory`, `fixCardTags`, `staleErrorPageIds`, `preferMetaTagsV2`), pinned by `CARD_UI_PIN`. |
| `src/support/opportunity-view/index-sources.js` | The I/O: site list, effective scope (brand, entitlement, FACS), the projected per-site opportunity reads, and `loadActiveSuggestionCounts`, the one caller of `rpc_opportunity_suggestion_counts`. Card mode adds `loadCardFields` (a JSON-path read of `opportunities`, never the blobs), `evaluateCardFlags` (LaunchDarkly) and `loadTrialTier` (the LLMO entitlement). |
| `src/support/opportunity-view/page-filter.js` | Card mode's page filter (`?mode=cards&siteId=&pageUrl=`): the scope check through the caller's `authorize`, the bounded per-opportunity keyset read of live suggestions, the matching, and the `page` member. See CONTRACT.md, "Page filter". |
| `src/support/opportunity-view/page-key.js` | `pageKey`, the one rule two page references match by. A leaf module, so the query validator (`parameters.js`) uses it without loading the filter. |
| `src/support/opportunity-view/page-suggestions.js` | The page-suggestions view, and the page registry the filter reads by (`PAGE_REFERENCE_TYPES`, `PAGE_URL_DATA_PATHS`, `WHOLE_DATA_PAGE_TYPES`, `pageReferenceOf`): one page rule for the view and the filter. |
| `src/support/opportunity-view/brand-sites.js` | The brand-to-site matcher, ported from the UI and held to `test/fixtures/opportunity-view/brand-sites-vectors.json`. |
| `test/fixtures/opportunity-view/card-rules-vectors.json` | Card mode's parity vectors: the UI's own code run over the cases of `generate-card-rules-vectors.mjs` (same directory) at the pinned revision. `test/support/opportunity-view/card-rules-vectors.test.js` holds the builder to them. |
| `test/it/shared/tests/opportunity-view-index.js` | Integration suite; its fixture is `test/it/postgres/seed-data/opportunity-view-index.js`. It needs the data-service image pinned in `test/it/postgres/docker-compose.yml` to contain the count RPC. |

The body is `{ scope, rows, warnings? }`; a row is `{ id, siteId, siteBaseURL, type, status,
title, tags, createdAt, updatedAt, hasView, activeSuggestions }`. `tags` is the record's stored
tags (strings only, in stored order, not trimmed, re-cased or de-duplicated) so a client can
classify rows the way the app's social and earned lists do, by type or by a `social` or `earned`
tag; the `isElmo` tag is on every row by eligibility. Rows are records, not UI cards: the
UI's card selection (one error page per type, lists, synthetic cards, trial gating, titles,
metrics) is not applied in this default mode. Records mode keeps the rule set it shipped with
(`project-elmo-ui` @`26290d2e7`) for compatibility; the brand matcher is pinned to @`b68134b55`.

**Card mode** (`?mode=cards`) is the Opportunities page: one row per card, in page order, with
`card` (`key`, `section`, `list`, `category`, `tags`, `displayType`, `synthetic`, `thumbnail`, `figures`) and a
body-level `trial`. It reproduces `project-elmo-ui` @`395073964` (`CARD_UI_PIN`). When the UI
changes a card rule, bump the pin in `generate-card-rules-vectors.mjs`, `index-builder.js`,
`CONTRACT.md`, the OpenAPI description of `mode=cards`, this file and the card-rules spec,
regenerate the vectors, and make the builder follow the diff. The design and its
approved deviations are in
[`docs/specs/2026-10-16-llmo-8467-opportunity-index-card-rules.md`](../specs/2026-10-16-llmo-8467-opportunity-index-card-rules.md).
On one site, `pageUrl` keeps only the cards with live suggestions about that page (the page
filter, CONTRACT.md "Page filter").

| Rule | Value |
|---|---|
| Status | `NEW`, `IN_PROGRESS`, filtered in the database |
| Tag | `isElmo` (the server pre-filter is exact, the UI's re-test is case-insensitive and trimmed) |
| Excluded types | `meta-tags`, `content-freshness`, `offsite-competitor-analysis` |
| Hidden at zero | `llm-error-pages-404`, `-403` and `-5xx` when `activeSuggestions` is exactly `0` |
| `hasView` | whether the type has a view family (`4xx`, `5xx`, `403` and unknown types do not) |

Scope: `brands/all` and a brand that matches no visible site both cover every organization site
the caller may view, which is all of them for a caller FACS does not narrow and only the
FACS-viewable ones for a resource-scoped caller (`brandSiteMatch: all-brands` and
`none-fell-back-to-all`). FACS is read once per request, and `?siteId=` is checked against that
scope (403 outside it). This holds on a brand route too: a caller admitted only by a grant on that
brand is resource-scoped (the wrapper sets no marker for them, so the brand scope asks the lookup to
rebuild it), and the raw `brands/all/opportunities` and `opportunities/count` routes use the same
FACS scope.

Three behaviours that look like bugs: a brand that matches no visible site shows the whole
organization as the caller may see it (as in the app); the row order follows `sites.updated_at`, so
it can change between calls (as in the app); and in records mode the stale duplicates of an
error-page type are listed, because records mode lists records where the app shows one card per
type (card mode shows one). In card mode a tagged `llm-blocked` record gives two Robots cards, its
own and the synthetic one, as the app does. `activeSuggestions: null` means unknown, never zero.

## Adding or changing a family

1. **One entry in `VIEW_FAMILIES`** (`src/controllers/opportunity-view.js`) declaring how the
   suggestion feed is read (`all`, exactly-these-statuses, or `none` for report-only) and which
   pure collector names the URLs the optional agentic-hits source is asked for. Per-type status
   sets stay defined beside the config that consumes them, not duplicated in the controller.
2. **A pure builder**: opportunity plus suggestions plus query in, view out. No I/O, no clock, no
   request context. Anything impure belongs in `sources.js`.
3. **Schemas named `LeanOpportunity*`.** The test harnesses compile schemas with
   `startsWith('LeanOpportunity')`, so a component named anything else is silently dropped from the
   compiled set and `$ref`s to it fail to resolve with no error at all. Example keys in
   `examples.yaml` use kebab-case `lean-opportunity-*` and are not filtered.
4. **A total row comparator.** See "Ordering is part of the contract"; tie-breaking on arrival order
   is a defect, not a style choice.
5. **A new stored source comes in three parts.** Its access function in `sources.js` (site access,
   entitlement, source route scope), which its loader calls before the read; its `LOADERS` entry;
   and its `SOURCE_ACCESS` entry. A `mode` that skips the sources (Prerender `ai-summary-matches`)
   runs only the access functions, and a unit test fails when one is missing.

The ordering around the table is fixed: query validation, site access, the opportunity, type-scoped
query validation, the suggestion-feed scope check, the suggestion read with dedup, stored sources,
builder. The feed is reduced to the authorized owned set before any provider runs, so a suggestion
the caller may not see never reaches a source.

## Tests

```bash
# unit, per file
npx mocha test/support/opportunity-view/<file>.test.js

# integration: all nine families (needs Docker; brings up Postgres, PostgREST and MinIO)
npx mocha --require test/it/postgres/harness.js --timeout 150000 \
  test/it/postgres/opportunity-view.test.js
```

Two guards cover classes of bug that ordinary assertions miss, and both are plain unit tests needing
no Docker:

- `order-stability.test.js` rebuilds all nine families from the committed fixtures under three
  deterministic feed permutations and requires byte-identical output. A test that feeds rows in one
  fixed order cannot see an unstable comparator; this one can. It was verified by removing
  tie-breaks and watching it fail, not by watching it pass.
- `source-routes.test.js` holds every native route the source layer re-asserts to one of the two
  capability maps. A renamed route would otherwise leave a stale string that resolves to nothing,
  which for an S2S caller means no capability check at all and looks like a route with nothing to
  check.
- `fixture-ids.test.js` rejects an id the baseline seed already owns, a duplicate across fixtures, an
  orphan suggestion, and a missing private marker. Without it those surface only as a PostgREST 409
  inside a Docker `before` hook, which reads like harness flake rather than a fixture bug.

## Fixtures are captured, not written

Integration fixtures come from real production opportunities via
[`test/it/tools/capture-fixture.mjs`](../../test/it/tools/capture-fixture.mjs), which redacts the
tenant on the way in: URLs are rewritten to synthetic paths (including URLs embedded in prose and
URLs used as object keys), the site host and brand name are replaced everywhere, including in the
opportunity's own title, description and guidance, real ids become synthetic ones, and the tool
refuses to write a file that still names the tenant anywhere in its text. Review the diff anyway:
no rule can anticipate every field a new producer adds.

Beyond the host and brand, review turned up four classes the host-and-brand rules could not reach,
all of which are now synthetic in the committed fixtures and all of which a new capture must handle
through `--vocabulary`:

- **Third-party review and comparison URLs.** A real `competitor.com/...-vs-<brand>` page resolves
  the moment someone substitutes a candidate brand, so the anonymisation was pseudonymous at best.
  Those hosts, and the third-party brand names in their slugs and prose, are synthetic `.test`
  equivalents, mapped one-to-one so per-source counts are unchanged.
- **Locations.** Street addresses and city/state pairs in suggestion content are replaced with
  synthetic ones. Watch for the form without a comma (`City ST`): every comma-anchored search
  missed it, and it was the last instance found.
- **People and company figures.** A named founder or executive, revenue, income, assets, equity,
  employee counts and index listings all identify the tenant. Synthetic.
- **Marketing copy.** A distinctive sentence is searchable, so production prose is paraphrased
  rather than lightly edited.

Still **not** redacted, by decision: the fixtures' suggestion ids, which are opaque and predate the
tool synthesising ids; and the public-company Wikipedia infoboxes in the Wikipedia fixture (IKEA,
Williams-Sonoma and the rest), which are public encyclopedic fact about public companies, identify
nobody's customer relationship, and are the point of that fixture.

Regenerating a fixture with the current tool will therefore produce a larger diff than a
producer-shape change alone explains. That capture is deliberate:
real producer data has pinned facts that hand-written fixtures got wrong every time, including the
two-decimal TTFB, the `w{WW}-{YYYY}` period spelling, and rows whose measured value is a genuine
zero rather than a missing one.

```bash
POSTGREST_URL=https://<host> node test/it/tools/capture-fixture.mjs \
  --oppty <uuid> --name <exportPrefix> --out test/it/postgres/seed-data/opportunity-view-<x>.js \
  --id <fixtureUuid> [--max 25] [--drop field] [--no-facet field] \
  [--vocabulary ./local-vocabulary.json]
```

PostgREST returns table rows, which is the shape `insertRows` already wants, so there is no DTO to
invert. The tool trims by an explicit diversity rule rather than a slice (one row per distinct value
of every low-cardinality stored scalar, the rows with the deepest nested arrays, a sample of every
non-primary status) and rewrites customer URL paths to synthetic ones keyed by stored category.
Regenerate a fixture when a producer changes shape; do not hand-patch it. Review the diff before
committing, since the tool cannot know every field a new producer might add.

Finding a candidate: query the type through PostgREST. Aggregates are disabled there, so count with
`Prefer: count=exact` and `Range: 0-0` and read the `Content-Range` header.

## Known gaps

- Integration expectations are derived from this implementation, so they are characterization tests:
  they catch regressions, they do not prove parity with what the clients used to compute. The real
  oracle is the previous client-side projection; comparing against it needs the rendered output
  captured alongside the payloads, plus an explicit known-divergence list, because some behaviour is
  deliberately new (Prerender's global high-impact normalization and uncapped display are not
  parity).
- Prerender's ordinary-user integration path reaches only a PARTIAL 200 in the harness: the fixture
  org's LLMO entitlement is `FREE_TRIAL` and the IT user has no trial profile, so the
  deployed-prerender read fails for it and the view degrades with `prerender-deployment-unavailable`.
  That is now useful rather than merely blocked, because it is real end-to-end evidence of the
  degradation path instead of a stub, but the full projection is still only exercised through the
  admin. Granting the fixture org a PAID LLMO entitlement, or the IT user a trial profile, would
  close it.
- `LLMO_SHEETDATA_SOURCE_URL` (`src/controllers/llmo/llmo-utils.js`) is a hardcoded constant rather
  than env-configurable, so any sheet-backed source reaches the real upstream from the harness.
  Making it overridable plus a small local mock would let `summarization`'s citation facets be
  driven end to end; today they are unit-tested only.
- Capture-tool drift: the committed fixtures were captured before the tool synthesised ids and
  rewrote prose-embedded URLs, so they were brought in line by hand rather than regenerated
  (`fixture-ids.test.js` keeps the ids synthetic). Regenerating any of them will produce a bigger
  diff than a producer-shape change alone explains.
