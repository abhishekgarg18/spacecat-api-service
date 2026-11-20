# Opportunity index: the Opportunities page card rules (card mode)

| Field | Value |
|-------|-------|
| **Status** | Decided |
| **Author** | Char |
| **Created** | 2026-10-16 |
| **Updated** | 2026-10-27 (LLMO-8782: `viewer` flag context) |
| **Decided** | 2026-10-16 |
| **Approvers** | Char (RFC project-elmo-ui#109 decision owner); Ekrem Dogan (ABV MCP owner, for the contract) |
| **Jira** | LLMO-8467 (sub-task of LLMO-8458, epic LLMO-7385). Consumer: LLMO-8468 |

Placement: this repo, by the 70% rule of `mysticat-architecture/DOCUMENTATION-GUIDE.md`. Most of
it is the implementation of the index in `spacecat-api-service`, and the index contract already
lives here (`docs/opportunity-view/CONTRACT.md`).

## Summary

- RFC project-elmo-ui#109, Decision 3: the opportunity index takes over the rules of the
  Opportunities page ("full" index).
- This spec adds an **opt-in card mode** to the existing index routes: `?mode=cards`.
- In card mode, each row is one card of the page, in the page's order, with its section,
  category, tags, display type and the cheap card figures.
- The default response (records mode) does not change. The ABV MCP keeps working until its
  follow-up switches to card mode.
- Parity rule: card mode reproduces the UI at `project-elmo-ui` @`395073964` (re-pinned
  2026-11-19 from @`b68134b55`, `origin/main` 2026-10-16; see "Changes after the decision").
  It does not fix UI behavior. Each place where it cannot reproduce the UI is listed
  in "Deviations" and needs explicit approval.

## Problem

- The index applies only the basic list rules (status, `isElmo`, three excluded types, empty
  error pages, `hasView`).
- The UI applies the rest itself (`hooks/useNewOpportunities.ts`, `utils/dataUtils.ts`,
  `utils/techGeoOpportunityUtils.ts`, `components/dashboards/opportunities/OpportunitiesDashboard.tsx`).
- The ABV MCP re-implements two of these rules (newest error page, social/earned) and misses the
  others. So the UI, the MCP and Ask Abby can list different cards.

## The UI rules (inventory, taken at `project-elmo-ui` @`b68134b55`)

Input: the raw feed `GET /org/{orgId}/brands/all/opportunities` (records tagged `isElmo`, plus
`prerender` and `llm-blocked` of any tag, status `NEW`/`IN_PROGRESS`), filtered to the brand's
sites (`useBrandAggregatedOpportunities.ts:86-98`). The index already reads the same records and
resolves the same scope (`brand-sites.js`).

| # | Rule | UI source |
|---|---|---|
| R1 | Valid record: `isElmo` tag (trimmed, case-insensitive) and status `NEW`/`IN_PROGRESS` | `dataUtils.ts:122-133,183-184` |
| R2 | Newest error-page record per type (`llm-error-pages-404/403/5xx`), over **all records of the scope** (all sites of the brand), status `NEW`/`IN_PROGRESS`, any tag. Newest = strictly greater `updatedAt`; on a tie or an invalid date the first record in feed order wins. Older records are not cards | `dataUtils.ts:457-478`; `useNewOpportunities.ts:180-187,214` |
| R3 | The newest error-page record is hidden when it has exactly 0 active suggestions. An unknown count does not hide. An older record never comes back | `useNewOpportunities.ts:189-207,216`; `useHiddenErrorPageOpportunityIds.ts` |
| R4 | Five lists. **tech-geo**: R1, type in `TECH_GEO_OPPORTUNITY_TYPES` (includes `llm-blocked`), not `prerender`, after R2/R3. **tech-seo**: R1, type in `TECH_SEO_OPPORTUNITY_TYPES`, not tech-geo, `meta-tags` only when `FT_LLMO-2717` is on. **content**: R1, not a tech-geo/tech-seo type, not social/earned (type or tag), and `content-freshness` only with `FT_LLMO-4911`, `offsite-competitor-analysis` only with `FT_LLMO-COMPETITOR-ANALYSIS`, `llm-content-gaps` only with `FT_LLMO-2275`. **social**: R1, not `prerender`/`llm-blocked`, social type or `social` tag. **earned**: same with earned types or `earned` tag | `useNewOpportunities.ts:81-85,209-281`; `types/opportunities.ts:37-62` |
| R5 | Meta-tags V2 preference: when the tech-seo list holds more than one `meta-tags` record, keep one per site: the newest (`updatedAt`, else `createdAt`) among the V2 records (`data` has `total_tags` or `tags_with_fixes`), else among all. The kept records move to the end of the list | `dataUtils.ts:192-236`; `useNewOpportunities.ts:226-238` |
| R6 | Synthetic Robots card: one card for the whole page, built from the **first** `llm-blocked` record in feed order (any tag). Id `techgeo-llm-blocked`, no site, tags `isElmo`, `tech-geo`. A tagged `llm-blocked` record also gets its own tech-geo card (R4), so the page shows both | `useNewOpportunities.ts:328-330`; `techGeoOpportunityUtils.ts:171-201` |
| R7 | Prerender cards: one per site, from the first valid (R1) `prerender` record of that site. The card exists when the record has at least one suggestion in `NEW`, `PENDING_VALIDATION`, `APPROVED`, `IN_PROGRESS`, `FIXED` or `SKIPPED`, or when `data.scrapeForbidden === true`. Tags: the record's tags plus `tech-geo` | `useNewOpportunities.ts:341-345,367-407`; `usePrerenderGains.ts:313-326`; `techGeoOpportunityUtils.ts:60-145` |
| R8 | List order inside tech-geo: R4 records, then the R6 card, then the R7 cards (site order) | `OpportunitiesDashboard.tsx:292-311` |
| R9 | Sections: a card in tech-geo or tech-seo is `technical`; in social or earned `offsite`; else `onsite`. The "All" view shows `onsite`, `technical`, `offsite`, in that order. No sort inside a section: cards keep list order (content, tech-geo, tech-seo, social, earned), and each list keeps feed order | `OpportunitiesDashboard.tsx:313-321,414-420,717-721` |
| R10 | Category: `determineCategoryTag` (tag or type: `tech-geo`, `tech-seo`, `social`, `earned`, `commerce`, else `content`). Card tags: `fixOpportunityTags` (adds the category, drops type words and a stray `content`) | `dataUtils.ts:145-181` |
| R11 | Display type of offsite cards: a `generic-opportunity` in social is `social-community`, in earned `earned-content` | `dataUtils.ts:250-430` |
| R12 | "N issues": `guidance.recommendations.length` when `recommendations` is an array; nothing for 0. Synthetic cards have no guidance | `OpportunitiesDashboard.tsx:682-690`; `opportunityGuidanceUtils.ts:26-30` |
| R13 | Traffic figures: `data.projectedTrafficLost` and `data.projectedTrafficValue`, shown on non-technical record cards | `OpportunitiesDashboard.tsx:647-656`; `opportunityMetrics.ts:39-59` |
| R14 | Prerender figures: `totalUrls` (non-deployed URLs) and `estimatedContentGain` (average gain), from suggestion content plus `status.json` and deployed-URL files, one fan-out per site | `useBrandAggregatedPrerenderGains.ts:112-165`; `techGeoOpportunityUtils.ts:82-116` |
| R15 | Titles: localized by type in the client, else the stored title | `OpportunitiesDashboard.tsx:104-139` |
| R16 | Flags are evaluated **once per page**: organization = SpaceCat org id with the signed-in user's IMS org; site = the selected brand's primary site (`baseSiteId`, `baseUrl`); no site on "All brands". An unresolved flag reads as off | `useFeatureFlagContext.ts:64-115`; `BrandContext.tsx:280-297`; `useNewOpportunities.ts:81-85` |
| R17 | Trial gating: a `FREE_TRIAL` caller (unless `FT_LLMO-3771`) sees locked cards, not fewer cards. The allowed types come from the **selected site's** prerender gains, else from the first of TOC, Summarization, FAQ, Multimedia with 10 or more URLs. Admin preview (`?previewOpportunities=true`) is per user. Allowed cards and sections sort first | `useTrialOpportunityGating.ts:96-217`; `OpportunitiesDashboard.tsx:672,723-733` |
| R18 | Site filter: after composition, by `siteBaseURL`; the R6 card has no site and drops out | `OpportunitiesDashboard.tsx:337-366` |
| R19 | Social/earned file data (`brandpresence-*.json`) is **not** used under brand aggregation; only records | `useNewOpportunities.ts:447-503` |

## LaunchDarkly check (2026-10-16, production, project `llm-optimizer`, read-only)

| Flag | State | Targeting |
|---|---|---|
| `FT_LLMO-2717` meta-tags | on, fallthrough false | `site.baseUrl` (1 rule), `organization.identityProviderId` (1 rule) |
| `FT_LLMO-4911` content-freshness | on, fallthrough false | `organization.identityProviderId` (2 rules) |
| `FT_LLMO-2275` content coverage | on, fallthrough false | `site.baseUrl` and `organization.identityProviderId` (2 rules) |
| `FT_LLMO-3771` skip trial gating | on, fallthrough false | about 40 rules on `site.baseUrl` or `organization.identityProviderId` |
| `FT_LLMO-COMPETITOR-ANALYSIS` | does not exist | always off |

- No flag is fully released, so each one moves to SpaceCat.
- No rule uses `entitlement` or a user attribute. The acceptance criterion holds.
- The SpaceCat SDK key is the production key in dev too, so dev tests read production values.

## Proposed design

### 1. Compatibility: an opt-in query parameter (option b)

- `?mode=records` (default) or `?mode=cards`. Any other value is 400.
- Records mode is unchanged, byte for byte: same rows, same rules, no flag evaluation.
- Card mode is additive. The MCP opts in with its follow-up PR.
- Rejected: (a) annotate every row. It adds rows (R6) and brings back excluded rows (flagged
  types), so the default output changes. (c) a new route. It duplicates the route maps, FACS
  classification, capabilities and OpenAPI for the same scope.

### 2. Card mode body

```json
{
  "scope": { "...": "as today" },
  "rows": [
    {
      "id": "…", "siteId": "…", "siteBaseURL": "…", "type": "generic-opportunity",
      "status": "NEW", "title": "…", "tags": ["isElmo", "social"], "createdAt": "…",
      "updatedAt": "…", "hasView": true, "activeSuggestions": 3,
      "card": {
        "key": "…", "section": "offsite", "list": "social", "category": "social",
        "tags": ["isElmo", "social"], "displayType": "social-community", "synthetic": null,
        "thumbnail": null,
        "figures": { "issues": 2, "projectedTrafficLost": null, "projectedTrafficValue": null }
      }
    }
  ],
  "trial": { "tier": "FREE_TRIAL", "gatingSkipped": false }
}
```

- `rows` holds the cards in the page's order (R8, R9). The record fields are the source record's.
- `card.key` is unique. It is the record id, or `techgeo-llm-blocked` for the R6 card. A row `id`
  can repeat in card mode (R6 shares its source record).
- `card.synthetic`: `null`, or `llm-blocked` for R6. Prerender cards (R7) are records, not
  synthetic.
- `figures`: R12 and R13 only. Both are `null` where the UI shows nothing (technical cards, R6,
  prerender). `issues` is the array length, `0` included.
- `trial`: org facts only (see 4).
- `warnings` is omitted when empty, as in records mode.
- Schemas: `LeanOpportunityIndexCard*`. Examples: `opportunity-index-cards-*`.

### 3. Flags

- Four flags evaluated **once per request**, as the page does (R16), plus a constant (below). One
  multi-context:
  - `environment`: `AWS_ENV`;
  - `organization`: key = SpaceCat org id, `identityProviderId` = the **routed organization's**
    IMS org (Decision 1), not the caller's;
  - `site`: with `siteId`, the `siteId` site on every route (LLMO-8677, see section 9); else, on a
    brand route, the brand's `baseSiteId` with `baseUrl`; none on `brands/all`;
  - `viewer` (LLMO-8782, see "Changes after the decision"): for a user session, the session's IMS
    org as `key` and `identityProviderId`; none otherwise.
- `FT_LLMO-COMPETITOR-ANALYSIS` is a constant `false`.
- When LaunchDarkly cannot answer: each flag reads as off (the UI does the same), the response is
  200, and it carries warning `flags-unavailable`.

### 4. Trial gating

- SpaceCat returns the org facts: `trial.tier` (the routed organization's LLMO entitlement tier)
  and `trial.gatingSkipped` (`FT_LLMO-3771`). An entitlement read failure gives `tier: null` and
  warning `entitlement-unavailable`.
- The allowed-type qualification, the lock, the "allowed first" sort and admin preview stay in the
  client. Reasons:
  - gating locks cards; it does not change which cards exist or how they count (guiding rule:
    UI control);
  - the qualification reads the client's **selected site** (R17), which the request does not know;
  - admin preview is per user.
- The MCP does not gate (unchanged).

### 5. Social and earned

- SpaceCat does not read the `brandpresence-*.json` files. Under brand aggregation the UI does not
  read them either (R19), so records-only is parity.
- `card.displayType` carries `social-community` / `earned-content` (R11). The MCP drops its own
  rule and reads it.

### 6. Card figures and their cost

| Figure | Inputs | Cost in card mode |
|---|---|---|
| `issues` (R12) | `guidance->recommendations` | one JSON-path read per 100 shown ids (a GET `in` filter) |
| traffic (R13) | `data->projectedTrafficLost`, `data->projectedTrafficValue` | same read |
| R5 V2 test, R7 `scrapeForbidden` | `data->total_tags`, `data->tags_with_fixes`, `data->scrapeForbidden` | same read |
| `thumbnail` (the card image, LLMO-8468) | `data->thumbnail`: the page shows any stored value on every record card; card mode keeps it only as a normalized `https:` URL without a user part, of at most 2048 characters (a site editor can write it, every org user sees the card). `null` on the Robots and prerender cards, which the page builds without `data` | same read |
| R7 card existence | suggestion count in the six prerender statuses | one `rpc_opportunity_suggestion_counts` call per 500 prerender ids |
| R14 prerender `totalUrls`, `estimatedContentGain` | suggestion content, `status.json`, deployed-URL files, per site | **not in the index** |

- The JSON-path read never transfers the whole `data` blob (reddit/youtube `data` averages about
  83 KB, up to 580 KB in prod).
- Prerender figures stay out: one prerender view takes 9 to 14 s on a large site (LLMO-8459), and
  a brand can hold about 90 prerender sites (LLMO-7160). Clients keep their per-card read; the
  plan checks whether the prerender view summary (`affectedPages`, `estimatedContentGain`) gives
  the same numbers.

### 7. Titles

- `title` stays the stored title; `type` stays the stored type. Clients localize (R15).

### 8. Order

- Card order is a total comparator, applied by the builder:
  1. section (`onsite`, `technical`, `offsite`);
  2. list (`content`; `tech-geo` records, R6, R7; `tech-seo`, with R5's kept `meta-tags` last;
     `social`; `earned`);
  3. feed order: site rank (`sites.updated_at` descending, then site id), status descending,
     `updatedAt` descending, then id descending.
- This is the page's order for one read of the data. R2's tie-break ("first in feed order")
  uses the same total order, so it is deterministic.

### 9. Scope, FACS and `siteId`

- Scope, FACS, authorization and failures are unchanged. Every card comes from a record of the
  route's scope. The flags and the entitlement are read for the routed organization only. The
  JSON-path read and the count RPC receive only ids of rows already in scope.
- `?siteId=` in card mode: only that site is read, and the cards are the page's cards for a
  brand whose only site is that site. The newest error page is chosen within that site, the R6
  card comes from that site's first `llm-blocked` record, and the R16 `site` context is that
  site. The 403 for a site outside the scope is unchanged. The page's own site filter (R18) runs
  after composition over the brand; card mode leaves it to the client, which filters the cards
  of the route by `siteId` and drops the R6 card (the UI does this in the browser). Changed by
  LLMO-8677, see "Changes after the decision".

### 10. Re-pin

- Card mode pins `project-elmo-ui` @`395073964` (from @`b68134b55` until 2026-11-19). The
  constants name the UI files and lines, as of @`b68134b55`.
- Records mode keeps its rule set (frozen for compatibility). Its comments re-point to
  @`b68134b55`, and note that `llm-content-gaps` is flag-gated there (#179) in card mode only.
- `brand-sites-vectors.json` is regenerated at @`b68134b55`. `BrandContext.tsx` changed since
  @`26290d2e7` (#232, #238), so the vectors decide whether the matcher changes.

## Deviations (need explicit approval)

| # | UI behavior | Card mode | Prod today |
|---|---|---|---|
| X1 | A record in two lists (a tech type tagged `social`) renders as two cards | one card, in the first section by R9 precedence | 0 records |
| X2 | Flags use the signed-in user's IMS org | the routed organization's IMS org (Decision 1) | same for customers; differs for admins |
| X3 | A prerender card whose suggestions fail to load disappears | the count is unknown, so the card stays (the index never hides on unknown) | outage only |
| X4 | Trial gating qualification in the client | unchanged (stays client-side, see 4) | 4,964 `FREE_TRIAL` orgs |
| X5 | Prerender figures computed per site in the client | not in the index (see 6) | |
| X6 | `offsite-linkedin-analysis` was not in the UI's social list at @`b68134b55` | a social type (LLMO-9222), ahead of that pin; its records carry the `social` tag, so the cards were the same | ended 2026-11-19: the UI lists it at @`395073964` |

Decided 2026-10-16 (Char): X1 to X5 are approved. X6 (2026-11-18) was temporary and ended
2026-11-19: the pin moved to the UI change that lists LinkedIn (LLMO-9223, @`395073964`).

R6 (two Robots cards for a tagged `llm-blocked` record) is reproduced, not fixed (decided
2026-10-16). Every active `llm-blocked` record in prod carries `isElmo` (243 records), so this
affects every brand with one.

## Deviations from this spec in the implementation (declared in PR 212)

- Changed: a prerender card is also kept when the card fields are unknown (the JSON-path read
  failed), not only when the count is unknown.
  Why: the index never hides on unknown input; this extends X3 to the fields that carry
  `scrapeForbidden`.
  Intentional: yes
- Changed: a fifth warning, `card-fields-unavailable`, for a failed JSON-path read (figures `null`,
  no card hidden on them).
  Why: the design named only the flags and entitlement warnings; a failed figures read needs its
  own signal.
  Intentional: yes
- Changed: the page drops prerender suggestions without `data.url`; the status count cannot see
  that. It is a known edge in `CONTRACT.md`.
  Why: there were none in production on 2026-10-16; filtering by URL would need a new RPC.
  Intentional: yes
- Changed: with `siteId`, only the filtered site's records are counted and read for card fields.
  Why: review finding F02 on PR 212; the output is the same, the reads are smaller.
  Intentional: yes
  Superseded by LLMO-8677 (below): with `siteId`, only that site is read at all.

## Changes after the decision

- LLMO-8677 (2026-10-23): with `siteId`, card mode reads only that site and composes the cards
  of a brand whose only site it is, instead of composing over the route scope and filtering
  (section 9). The flags get that site as the `site` context on every route, in place of a brand's
  primary site (R16 extended as well as R18, section 3). So a per-site read can resolve a
  site-targeted flag differently from the page that shows the same site under its brand.
  Why: no client sent `siteId` in card mode (the UI filters by site in the browser), and the
  ABV MCP's per-site operations (LLMO-8632) need one site's cards: the old meaning read the
  whole organization for one site, and a newer error page on another site hid the site's own.
  Parity: `card-rules-vectors.json` has one-site cases, produced by the UI code at
  @`b68134b55` over one site's records (regenerated unchanged at @`395073964`).
  Approval: Char (decision owner); Ekrem Dogan (ABV MCP owner, for the contract): pending, requested
  on spacecat-api-service PR 270.
- Amendment to Decision 1 (LLMO-8782, 2026-10-27):
  - Card mode keeps evaluating the flags for the routed organization. The `organization`, `site`
    and `environment` contexts do not change.
  - Card mode adds one LaunchDarkly context kind, `viewer: { key, identityProviderId }`. Both
    values are the IMS org of the caller's session, read like the UI reads it: the `ims_org_id`
    claim of a local no-login token, else the first LLMO tenant of the session token.
  - The UI adds the same `viewer` context. So one rule works in the UI and on the server.
  - Existing rules do not read `viewer`, so they give the same result as before. For them,
    Decision 1 still holds: a customer, an admin and the ABV MCP see the same cards.
  - A rule that reads `viewer` is the one allowed exception. It makes a card depend on who is
    looking. Use it only for internal pre-release access, for example: viewer is the internal
    org AND site is X.
  - A caller without an LLMO session org (S2S, API key) has no viewer. A rule on `viewer` does
    not match for that caller.
  - The ABV MCP uses the same `/auth/login` session. So for the same user and org, the MCP gets
    the same viewer and the same cards as the UI.
  Why: a flag targeted at "internal IMS org AND site" matched on the page (whose `organization`
  carries the caller's IMS org) and never in card mode (whose `organization` carries the routed
  organization's), so a pre-release card stayed hidden for internal users. This narrows X2.
  Approval: Char (decision owner), 2026-10-27; Ekrem Dogan (ABV MCP owner, for the contract):
  approved on spacecat-api-service PR 297, 2026-10-28.
- Page filter (2026-10-27): card mode on one site takes `pageUrl` and keeps only the cards with
  live suggestions about that page, each with `page.activeSuggestions`, plus a `page` summary
  (`docs/opportunity-view/CONTRACT.md`, "Page filter"). It is additive and changes no card rule.
  Why: the ABV MCP's page operation (get-page-opportunities) used the URL index
  (`suggestion_urls`), which the producers do not keep complete, so it missed live suggestions.
  The filter reads the suggestions themselves and uses the page-suggestions view's page rule.
  Approval: Char (decision owner), 2026-10-28; Ekrem Dogan (ABV MCP owner, for the contract):
  pending, requested on spacecat-api-service PR 291.
- Re-pin to @`395073964` (LLMO-9222, 2026-11-19): the merge of the UI change that lists
  `offsite-linkedin-analysis` as a social type (LLMO-9223). Since @`b68134b55` the page builds its
  cards in `opportunityListCards.ts` (`buildLegacyListCards`) on its legacy read path, so the
  generator reads it there. Regenerating changed no existing vector, so no card rule changed; a
  social-types case was added. X6 ends.
  Read path: production renders the page from card mode itself (`opportunity-index: 'api'` in
  the UI's `OPPORTUNITY_READ_MODEL_ROLLOUT`, a code constant, not a runtime flag). The legacy
  path still runs in demo and with the developer-host `?readModel=legacy` override, and it is
  what card mode reproduces.

## Out of scope

- The sidebar count (`/opportunities/count` plus CDN types). The UI can use the card count later.
- The single-site page path and its fallbacks; demo mode (LLMO-8469 adds demo fixtures).
- `useSystemOpportunities` and `useOpportunityCrossSiteLookup` (LLMO-8468). Card mode carries what
  the first needs (`id`, `type`, `title`, `card.category`, `siteId`). The second needs `brandId`,
  which the index does not carry, so it stays on the raw route.
- The ABV MCP follow-up (separate PR after deploy).

## Validation gates

1. Parity vectors: `generate-card-rules-vectors.mjs` runs the UI's pure functions (R2, R5, R7
   existence, R10, R11, R6) and a copy of the page's composition at @`395073964`; the builder
   matches every vector.
2. Records mode: the existing unit and IT suites pass unchanged, and a records-mode response is
   byte-identical before and after.
3. Unit coverage: 100% lines and branches on `index-builder.js`, `index-sources.js`,
   `opportunity-view-index.js`.
4. Order stability: card mode is byte-identical under feed permutations.
5. IT: card mode on the PostgreSQL harness (error pages, `llm-blocked`, meta-tags V1/V2, flag
   stubs, trial tier, `siteId`).
6. OpenAPI lint, schema validation of the examples, `npm run type-check`, `npm test`.
7. Prod, read-only, after deploy: card mode against the Opportunities page for 3 to 5 orgs
   (trial and paid): cards, order, hidden cards, figures. Card-mode latency within the MCP's 28 s
   deadline on the largest org.
