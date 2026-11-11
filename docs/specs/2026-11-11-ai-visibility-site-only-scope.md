# LLMO-9733: SpaceCat AI Visibility site-only implementation

| Field | Value |
|-------|-------|
| **Status** | Backend PR 448 under review; deployment and UI validation pending |
| **Author** | Char |
| **Created** | 2026-11-11 |
| **Updated** | 2026-11-11 |
| **Decided** | 2026-11-11 |
| **Approvers** | User, through the ticket coordinator |
| **Jira** | [LLMO-9733](https://jira.corp.adobe.com/browse/LLMO-9733) |

## Summary

This is the service-local implementation grounding for optional AI Visibility
scope query parameter. It records handler wiring, outbound RPC
payloads, error handling, regression tests, and service validation gates; it does
not implement the UI or establish a platform-wide product design.

The documentation decision guide was read before creating this document. The
70% implementation-detail rule places this service-specific document here.
Any cross-repository product design belongs in mysticat-architecture/products/llmo/
and remains the coordinator's responsibility.

## Problem Statement

### Baseline before this PR

`grpc-utils.js:319–354` builds `{domain, name: domain}` and infers search type from
the target string. An apex host therefore cannot request SUBFOLDER. Some handler
helpers re-infer scope, and unsupported-target guards inspect paths rather than
an explicit scope.

### Desired State

One resolved target/search-type pair reaches every relevant primary, totals,
pagination, export, and fallback RPC. Omitted scope preserves current
behavior. Unsupported widgets return an explicit error before upstream calls.

### Gap Analysis

Read-only live verification on 2026-11-11, using dev credentials against the real
Semrush API, compared US / October 2026 with target `{domain:"optum.com",
name:"optum"}`. DOMAIN returned 7,889 owned citation URLs; SUBFOLDER returned 4,290,
comprising 4,287 www.optum.com URLs and three optum.com URLs. The 439
business.optum.com URLs disappeared. Mentions changed 19,174 -> 15,714 and
citations 28,726 -> 11,838. Visibility stayed 70 and audience stayed 506,197,863.
SourcesTotals was permission-denied in both modes; enumerated row counts matched
StatsByLLM.ownedSources. These are observed results, not proof for every widget,
market, or month.

## Goals and Non-Goals

### Goals

- Add the ticket's proposed `scope=domain|site-only` without a second spelling.
- Retain apex plus canonical www in site-only mode, excluding other subdomains.
- Preserve existing inferred scope and domain-derived target name when scope is absent.
- Keep supported lists, totals, exports, and fallback requests consistently scoped.
- Reject unsupported competitor and cited-source widgets without upstream calls.

### Non-Goals

- UI implementation; persistent brand defaults; Exact URL mode.
- Changing Semrush's visibility/audience calculations or filtering vendor
  responses locally to fabricate different aggregate scores.
- Changing competitor identities or adding a custom target-name parameter.
- Research/FTS, topic-ID-only, response-detail, or metadata API redesign.

## Proposed Solution

### Overview

Validate explicit scope centrally in `query-scope.js` before dispatch.
`resolveSearchType(domain, sp)` and `brandTarget(domain, sp)` consume that validated
scope in the handlers. Missing scope retains historical shape inference.
Propagate the resolved target/search type through secondary requests and fallbacks.

### Technical Design

The user approved this contract on 2026-11-11. Routes are GET requests relative
to `/llmo/ai-visibility`.

#### Query resolution and errors

- `scope` is optional, case-sensitive, and exactly `domain` or `site-only`.
  Omission retains today's apex/www DOMAIN, subdomain SUBDOMAIN, path SUBFOLDER
  inference.
- Both explicit scopes require a normalized registrable apex host or its sole
  `www` alias, with no non-empty path. Non-www subdomains, IPs, localhost, and
  path-bearing and trailing-dot targets return HTTP 400. Existing normalization of full URLs and
  a root trailing slash remains available; non-root paths are not discarded.
- Explicit `domain` selects DOMAIN. Explicit `site-only` selects SUBFOLDER and
  strips an actual `www` subdomain alias so apex and www inputs describe the
  same site. Registrable labels named `www`, such as `www.com` and `www.co.uk`,
  stay intact; `www.www.co.uk` normalizes once to `www.co.uk`.
- Always set `target.name` to the outbound `target.domain`, as in the baseline.
  RPCs with only `brandDomain`, notably TopBrandsByDomain, receive the same resolved
  domain without a separate name. Competitor identities remain independent.
- Reject duplicate `scope` parameters as invalid. New validation
  failures use HTTP 400 with exactly
  `{"error":"invalid_request","message":"<message>"}` and these messages:
  `scope must be one of: domain, site-only`;
  `explicit scope requires an apex domain or its www alias without a path`;
  `scope must be supplied at most once`.
- Existing errors when scope is absent remain unchanged.
- For valid site-only inputs on every competitor/cited-source endpoint below,
  return HTTP 400 with exactly
  `{"error":"unsupported_target","message":"This endpoint does not support scope=site-only."}`.
  Never issue an upstream RPC or fall back to whole-domain data. Preserve existing
  path-specific errors when explicit scope is absent.
- Routes outside the following inventory do not acquire scope semantics. When
  scope is supplied there, return HTTP 400 with
  `{"error":"invalid_request","message":"scope is not supported on this endpoint."}`.

#### Supported handler inventory and outbound wiring

| Route(s) | Service implementation changes |
|----------|--------------------------------|
| `/brands/stats` | `handlers/brands.js`: same target/searchType in StatsByLLM and StatsByCountry. |
| `/brands/topics` | Same target/searchType in BrandTopics and BrandTopicsTotals. |
| `/brands/prompts` | Same pair in Prompts and PromptsTotals, every engine and page. |
| `/brands/cited-pages` | Same pair in Sources and month totals; retain pair on targetDate retry; no unscopable SourcesTotals fallback for site-only. |
| `/brands/topic-opportunities` | Pass the resolved pair through fetchTopicOpportunityRawPromptPoolForLlm and fetchBrandPromptsPagesForOpportunities, both sort orders, every engine/page. |
| `/brands/top-brands` | Scope TopBrandsByDomain and all per-engine fallback calls; its schema has brandDomain, not target.name. |
| `/brands/source-opportunities` | Scope TopBrandsByDomain discovery plus GapSourceDomains and GapSourceDomainsTotals; primary target name equals its domain, competitor names remain separate. |
| `/v1/brand/stats-by-llm`, `/v1/brand/stats-by-country`, `/v1/brand/top-brands` | Apply identical resolution to protobuf JSON request construction; TopBrandsByDomain uses brandDomain. |
| `/v1/topic/brand-topics{,-totals,-export}`, `/v1/topic/gap-topics{,-totals,-export}` | Wire primary target/search type into lists, totals, and nested export requests. |
| `/v1/prompt/brand-prompts{,-export}`, `/v1/prompt/gap-prompts{,-totals,-export}` | Wire primary target/search type into lists, totals, and nested export requests. |
| `/v1/source/cited-pages{,-totals,-export}`, `/v1/source/gap-source-domains{,-totals,-export}` | Wire primary target/search type into lists, totals, and nested export requests. |

#### Unsupported site-only inventory

The scope parameter is recognized and validated on these routes, but valid
site-only requests return the exact unsupported response above:

- `/competitors/metrics`
- `/brands/competitors`
- `/v1/brand/competitors`
- `/v1/brand/competitors-stats`
- `/brands/cited-sources`
- `/v1/source/cited-sources`
- `/v1/source/cited-sources-totals`
- `/v1/source/cited-sources-export`

Some newer competitor RPCs carry searchType. Rejecting site-only on those widget
routes is an intentional ticket-level consistency rule, not a claim that every
competitor SDK message lacks the field. Omitted-scope behavior stays unchanged.

#### Service edits and regression assertions

1. `src/support/ai-visibility/grpc-utils.js` and `query-scope.js`: shared
   resolution/validation, two shared scope values, and a literal 27-route support
   allowlist plus eight unsupported routes. `test/support/ai-visibility/query-scope.test.js`
   covers absent/domain/site-only, apex and www aliases (including registrable
   www labels), paths/subdomains, duplicates, blank/unknown scope and invalid
   explicit targets. Every primary outbound target name equals its domain.
2. `src/support/ai-visibility/handlers/brands.js`: wire every supported legacy
   handler above. `citedPagesOwnedCountFromStatsByLlmForMonth` receives resolved
   searchType instead of re-inferring it from target.domain. Its scoped
   secondary totals and failure behavior are covered in the shared
   `query-scope.test.js`; this PR does not edit `handlers/brands.test.js`.
   Explicit-scope TopBrands/discovery calls preserve registrable www labels;
   omitted scope retains the historical normalization.
3. Competitor and cited-source handlers invoke `validateAiVisibilityQuery`
   before their pre-existing path-only guards and before any upstream call.
   The path-only guards remain intact for omitted-scope compatibility.
   Shared scope tests and HTTP tests assert the exact site-only 400 and zero
   RPCs on all eight routes, including bare optum.com. This PR does not add
   scope assertions to each individual competitor/cited-source test file.
4. Listed `src/support/ai-visibility/handlers/v1/{brand,topic,prompt,source}/*.js`:
   shared resolution feeds protobuf requests, including nested export requests.
   The shared scope suite checks list/totals/export payload parity and explicit
   independent competitors across gap source, topic and prompt requests. Mocked
   RPC payload tests are not a live vendor export check.
5. `src/controllers/ai-visibility.js` and `test/controllers/ai-visibility.test.js`:
   central validation enforces the explicit endpoint inventory before client
   creation. Existing query extraction, error passthrough, successful response
   normalization and srFilters behavior remain covered; default auth is unchanged.
6. `docs/openapi/ai-visibility-api.yaml` with shared parameters, responses,
   schemas and examples: exact scope enum/errors, apex+www semantics,
   unsupported-widget responses, domain-derived target names, unchanged vendor
   visibility/audience caveat, and legacy 400 errors alongside scope errors.
7. `test/it/shared/tests/ai-visibility.js`, invoked by the Postgres HTTP wrapper
   `test/it/postgres/ai-visibility.test.js`: all 35 registered GET routes are
   compared with the OpenAPI and policy inventories. Real HTTP checks verify
   scope/target propagation, www-label edge cases, duplicate/unlisted scope,
   unsupported/no-RPC behavior and the legacy response examples. Semrush
   methods are stubbed; this suite does not call the live vendor.

### Implementation Phases

Phase 1: Approve this API contract and grounding (completed 2026-11-11).
Phase 2: Shared resolution, legacy/v1 handler wiring, guards, and focused tests
(completed).
Phase 3: OpenAPI and service validation (completed); deployment and
coordinator-owned UI integration remain pending.

## Alternatives Considered

| Approach | Pros | Cons | Verdict |
|----------|------|------|---------|
| Optional scope with domain-derived names | Backward-compatible; vendor owner confirms names are ignored | Requires scope propagation to every helper | Selected |
| Optional scope plus optional brandName | Matches the initial suggested contract | Adds a parameter ignored by ai-seo | Superseded by user-directed removal |
| Change apex inference globally | Few edits | Changes existing brands without opt-in | Rejected |
| Filter source URLs locally | Easy visual change | Incorrect aggregates/totals and other widgets | Rejected |
| Persist per-brand scope defaults | Convenient defaults | Explicitly out of scope | Deferred |

### Decision Rationale

The live comparison validated SUBFOLDER on a bare host despite broader proto
wording. Optional scope preserves existing clients. Uniform explicit
unsupported errors prevent apparently valid but wrong whole-domain widget data.

## Success Criteria

### Functional Requirements

- [x] Every enumerated supported request passes scope and domain-derived targets unchanged
  through all primary, secondary, retry, pagination, totals, and export paths.
- [x] Every unsupported site-only endpoint returns the exact 400 without RPC calls.
- [x] Omitted scope retains pre-existing outputs, errors, and inference.
- [x] Existing path/subdomain targeting remains supported without explicit scope.

### Non-Functional Requirements

- [x] No credential, transport, configuration, persistence, or authorization change.
- [x] No additional vendor calls solely to implement scope.
- [x] No source-only filtering that leaves totals or aggregate metrics misleading.

### Validation Plan

- Gate A: Coordinator/user approval of this draft and exact UI/API contract.
- Gate B: Focused npm run test:files with explicit changed test paths, including
  grpc-utils, legacy brands/competitors, affected v1 tests, and controller tests.
  Assertions must inspect outbound payloads, fallback paths, and no-call guards.
- Gate C: npm test, npm run lint, npm run type-check, npm run docs:lint all pass
  after implementation; correct introduced failures before proceeding.
- Gate D: Read-only service canary for optum.com with both modes and target.name=optum.com;
  supported citation rows must contain only apex/www in site-only mode, totals
  must agree, unsupported routes must return the documented response, and an
  omitted-scope call must match the baseline.
- Gate E: Coordinator-owned UI integration verifies toggle propagation to every
  supported Overview widget and explicit unsupported rendering. Unchanged vendor
  visibility/audience is not evidence that citation scope was ignored.

Initial pre-implementation validation on 2026-11-11: the existing focused grpc-utils,
legacy brands/competitors, and controller suites passed (483 tests).
`npm test` was run before the documentation commit and exited 1: global
line/statement coverage was 64.6%, below the configured 90% threshold.
Only this Markdown file differs from the starting checkout; no implementation
was changed. Subsequent baseline investigation below resolved the environment
problem without changing dependencies, tests, coverage thresholds, or exclusions.

### Baseline coverage investigation

Before any implementation edits, `origin/main` was
`4322452488eec9170ccc63d22d48e7832b7766d5`; the branch differed only by this
Markdown document. `git diff origin/main -- src test package.json .github
third-party` was empty.

- The default shell used Node 24.1.0, while `.nvmrc` pins 24.15.0.
- `npm test` under 24.1.0 failed: the initial coverage was 64.6%; a repeat
  reported 8,452 passing / 224 failing and 55.96% coverage. This was not merely
  an isolated coverage-threshold failure.
- `npm run test:serial -- --forbid-only` under 24.1.0 failed during loading with
  `ERR_REQUIRE_ASYNC_MODULE` in Mocha's esm-utils, requiring
  `test/controllers/brands.test.js`; coverage was 16.61%.
- Exact corrected baseline command: `mise exec node@24.15.0 -- npm test`.
  Result: exit 0, 33,247 passing, 99.35% statement/line coverage,
  97.08% branches, and 99.25% functions.
- The reusable CI lint-test-coverage action runs `npm run test` directly or
  through the metrics wrapper with `["npm","run","test"]`; the service has not
  selected a different coverage command. CI uses Node 24.
- All subsequent gates use `mise exec node@24.15.0 -- ...`. Do not lower
  coverage thresholds or mask the old-runtime test failures.

### Scope-only contract validation (historical)

After the user-directed removal and normal merge of `origin/main` at `6171096b6`,
all commands ran under Node 24.15.0. The examples resolution preserves the
complete union of both parents' examples, including main's sentiment distribution:

| Gate | Command | Result |
|------|---------|--------|
| Focused scope/controller | `npx mocha --require test/unit-network-guard.js --timeout 10000 --reporter dot test/support/ai-visibility/query-scope.test.js test/controllers/ai-visibility.test.js` | 210 passing |
| Full suite | `npm test` | 33,616 passing; statements/lines 99.35%, branches 97.09%, functions 99.27% |
| Real HTTP integration | `npx mocha --require test/it/postgres/harness.js --timeout 30000 --reporter spec test/it/postgres/ai-visibility.test.js` | 82 passing; isolated stack torn down |
| Repository lint | `npm run lint` | Exit 0; existing ESLintEnvWarning notices |
| Type checks | `npm run type-check` | Both base and strict tiers pass |
| OpenAPI | `npm run docs:lint` | Valid, exit 0; 261 warnings |
| Diff whitespace | `git diff --check` | Pass |

Prefix every command with `mise exec node@24.15.0 --`. The HTTP suite uses the
documented isolated Compose project/ports and stubs only Semrush gRPC methods.
All 35 scoped HTTP registrations, exact unsupported/no-RPC guards, trailing-dot
rejection, duplicate scope and unlisted-route scope rejection remain covered.
The reduced test counts remove obsolete custom-name cases, not scope coverage.

### Historical Stage 3 validation results

This receipt describes the initial implementation before the user-directed
contract simplification below; its named-request test cases are historical.

Implementation commit: `17fee18c` (`feat: LLMO-9733 add explicit AI Visibility
site scope`). No push, PR creation, or deployment was performed.

All commands ran in the assigned worktree under the pinned runtime:

| Gate | Exact command | Result |
|------|---------------|--------|
| Focused suite | `mise exec node@24.15.0 -- npm run test:files -- test/support/ai-visibility/*.test.js test/support/ai-visibility/handlers/*.test.js test/support/ai-visibility/handlers/v1/*/*.test.js test/controllers/ai-visibility.test.js` | 1,066 passing |
| Full suite | `mise exec node@24.15.0 -- npm test` | 33,410 passing; exit 0 |
| Coverage | Same full-suite command | Statements/lines 99.35%, branches 97.09%, functions 99.26% |
| Lint | `mise exec node@24.15.0 -- npm run lint` | Exit 0; existing ESLintEnvWarning notices elsewhere in the repository |
| Type checks | `mise exec node@24.15.0 -- npm run type-check` | Both base and strict tiers passed |
| OpenAPI | `mise exec node@24.15.0 -- npm run docs:lint` | Valid, exit 0; 261 warnings |
| Diff whitespace | `git diff --check` | Passed |

After the final test-loop lint-only adjustment, the controller and query-scope
suites were rerun: 183 passing. Commit hooks also passed lint-staged,
OpenAPI lint, and both type-check tiers without bypasses.

The new matrix covers every supported legacy and v1 handler in inferred,
explicit-domain, named site-only, and fallback-name site-only modes; nested export
requests; unsupported-route no-call guards; invalid inputs; cited-page date/stats
fallbacks; top-brand engine fallback; opportunity engine/sort/pagination fan-out;
and preservation of competitor identities.

Live checks through the implemented functions, with credentials held only in
memory, also passed:

- `handleBrandCitedPages` with domain `www.optum.com`, site-only, omitted
  brandName, US / October 2026 returned HTTP-equivalent status 200, total 4,290,
  all 4,290 rows, and only www.optum.com (4,287) / optum.com (3).
- `handleGapSourceDomains` and `handleGapSourceDomainsTotals` with named
  site-only scope returned status 200, the three filtered domain rows described
  below, and matching ALL count 3. No non-www Optum subdomain row appeared.

These are local-handler/live-vendor canaries, not proof of a deployed HTTP
endpoint or UI integration. Backend-first deployment and the UI gate remain
the coordinator's responsibility.

## Agreed deviations

### Remove the custom brand-name parameter

On 2026-11-11, the user directed complete removal of the `brandName` query
parameter. Dima Gulkin, the Semrush API owner and reviewer, confirmed that ai-seo
ignores brand names and that a root domain with SUBFOLDER is sufficient to isolate
the site (confirmation relayed by the user/coordinator). The repeated live
Sources/StatsByLLM canary below supports this: setting both target fields to
`optum.com` still returned exactly 4,290 apex/www-only URLs and zero non-www
subdomain URLs.

The final contract exposes only optional `scope=domain|site-only`. Remove custom
name parsing, blank/length/control validation, duplicate-name validation,
unlisted-route name rejection, OpenAPI parameter/schema/examples, and associated
unit/HTTP cases. Always use the domain as `target.name`. Unrelated response fields
named `brandName` are unchanged. Retain the trailing-dot guard, duplicate-scope
validation, exact unsupported-site-only responses, strict scope rejection outside
the inventory, gap-source support, and backend-first rollout ordering.

This decision supersedes the earlier name parameter and its review decisions.

### Historical user-directed review decisions

Before the removal above, the user resolved four review questions on 2026-11-11:

1. Accept a 200-Unicode-character limit after trimming `brandName` and reject
   supplied C0/C1 control characters. Both return HTTP 400 `invalid_request` with
   the exact messages above. Unit and real HTTP integration tests cover the
   boundary and controls; OpenAPI declares `maxLength: 200` for the trimmed name.
2. Reject trailing-dot targets such as `optum.com.` when either explicit scope
   is supplied, using the existing invalid-target message. Omitted-scope target
   handling is unchanged.
3. Keep strict rejection of both new parameters outside the approved route
   inventory. Ignoring them could return whole-domain data while a client
   believes site-only was applied, which is the silently wrong result this ticket
   forbids.
4. Keep TopBrandsByDomain routes accepting `brandName` but not transmitting it:
   the upstream schema has no name field, and the UI sends the same scope/name
   pair to every supported widget. Scope is still honored; rejecting the name
   would break Top Brands in site-only mode.

Only the trailing-dot restriction and strict rejection of scope outside the
inventory remain part of the final scope-only contract. The name-specific
decisions and their validation/tests were superseded and removed.

### Competitor presentation

The user chose whole-domain competitor data with a **"Root domain data"** badge
in the UI, instead of an unsupported competitor widget. The UI omits `scope` on
these calls. The backend still rejects explicit `scope=site-only` on every
competitor route with the exact documented 400 unsupported_target response.
No backend silent fallback or response relabeling is introduced.

### Gap-source-domains decision and canary

The UI's Cited Sources widget calls
`/v1/source/gap-source-domains{,-totals,-export}`, not the older cited-sources
routes. The user required a real canary before retaining this supported status.

Read-only canaries on 2026-11-11 used dev OAuth credentials against
`https://grpc-api.semrush.com`, US (15), ALL models (999), October 2026,
SUBFOLDER (3), target `{domain:"optum.com",name:"optum"}`, kind ALL (1),
and range limit 100 / offset 0.

- The first unfiltered gap-source page contained 100 domain rows and no
  non-www Optum subdomain rows.
- A targeted closure request used
  `dimensionFilterQl: 'domain CONTAINS "optum.com"'` and the handler-equivalent
  competitor `[{domain:"optum.com",name:"optum"}]`; the final implemented-handler
  canary used its actual default `[{domain:"optum.com",name:"optum.com"}]`
  and confirmed the same rows/counts.
- All three matching rows were `practiceatoptum.com` (2 sources, 1 prompt),
  `optum.com.br` (2 sources, 2 prompts), and `optum.com` (3,772 sources,
  6,785 prompts, targetMentions 5,258).
- No business.optum.com or other non-www Optum subdomain row appeared.
  GapSourceDomainsTotals agreed on ALL count 3 (SHARED 1, WEAK 2, others 0).
- Decision under the user's conditional rule: **keep gap-source-domains,
  totals, and export supported**. Their target/searchType must remain
  identical. The older cited-sources routes remain unsupported for site-only.
- Evidence limitation: this RPC returns domain aggregates, not individual
  cited URLs. The domain-row canary is not independent URL-level proof of
  every contributing citation or of other markets/months.

### Domain-derived target-name canary

Repeated Sources and StatsByLLM with `searchType=SUBFOLDER`,
`target={domain:"optum.com",name:"optum.com"}`, US / October 2026.
Sources returned all 4,290 rows (limit 10,000, offset 0): 4,287
`www.optum.com`, three `optum.com`, zero non-www subdomain URLs.
StatsByLLM agreed on ownedSources 4,290, mentions 15,714, citations 11,838,
visibility 70, and audience 506,197,863. These match the original name="optum"
site-only results. This supports removing the custom-name parameter.

### Independent-competitor scope verification (human review F-3)

The user authorized read-only canaries on 2026-11-11. In the observed vendor
behavior, `searchType` scopes the primary `target.domain`; independent
`competitors[]` retain whole-domain data. Keep competitor request builders
unchanged. This decision does not change the separate competitor-widget routes'
unsupported site-only response or their whole-domain UI badge.

The calls used the repository's gRPC client against `grpc-api.semrush.com`,
with dev credentials held only in process memory. No workspace/project ID was
required. All brand objects used `name=domain`.

Four arms held the primary-domain string constant within each scope pair:

- A1/A3: target `optum.com`, competitor `clevelandclinic.org`, DOMAIN (1) /
  SUBFOLDER (3).
- B1/B3: target `clevelandclinic.org`, competitor `optum.com`, DOMAIN (1) /
  SUBFOLDER (3). These controls measure actual competitor-domain narrowing
  after moving that same brand into the primary role.

Gap requests shared `country:15` (US), `llm:999` (ALL) and
`targetDate:"2026-10"`. Lists used limit 100 / offset 0, ALL gap kind, and DESC.
GapSourceDomains filtered `domain CONTAINS "clevelandclinic.org"` and inspected
the exact `clevelandclinic.org` row, not substring lookalikes. GapTopics filtered
`topic CONTAINS "abdominal"` and compared identical topic hashes. GapPrompts
submitted `sourceDomain:"my.clevelandclinic.org"` and compared identical prompt
hash/LLM pairs. Prompt totals retained that source-domain filter; source/topic
totals had no list filter. Server normalization of the source-domain filter was
not independently assessed.

Positive controls establish substantial non-www citation coverage.
Standalone Cleveland Clinic StatsByLLM returned DOMAIN / SUBFOLDER mentions
624,246 / 2,245, citations 2,328,149 / 619, and owned source URLs 28,730 / 352.
The first 100 DOMAIN Sources URLs contained 99 `my.clevelandclinic.org` and
one `health.clevelandclinic.org`; the first 100 SUBFOLDER URLs contained
81 `www.clevelandclinic.org` and 19 `clevelandclinic.org`. These are sampled
host counts, not full enumeration.

| Cleveland Clinic metric | A1: competitor DOMAIN | A3: competitor SUBFOLDER | B1: primary DOMAIN | B3: primary SUBFOLDER |
|-------------------------|----------------------:|-------------------------:|-------------------:|----------------------:|
| GapSourceDomains own-domain row gapMentions | 590,529 | 590,529 | 590,529 | 1,824 |
| GapTopics topic 2666190676654146775 mentions | 8,600 | 8,600 | 8,600 | 11 |
| GapPrompts prompt 7467605364579398498, LLM 2, mentions | 1 | 1 | 1 | 0 |
| GapPromptsTotals participant-present prompts | 590,529 | 590,529 | 590,529 | 1,824 |
| GapTopicsTotals participant-present topics | 43,228 | 43,228 | 43,228 | 1,619 |
| GapSourceDomainsTotals participant-present domains | 95,380 | 95,380 | 95,380 | 3,852 |

With one competitor, competitor-present totals sum MISSING, WEAK, SHARED and
STRONG; primary-present totals sum WEAK, SHARED, STRONG and UNIQUE. These are
the role-specific kind buckets, not ALL union totals. Their definitions are
in `third-party/ai-seo-ts/common/types_pb.d.ts`; all observed partitions summed
to ALL. For example, prompt competitor counts were 590383+0+146+0 in A1 and
590499+0+30+0 in A3, both 590,529.

The measured topic is "Abdominal Pain and Discomfort" and has zero Optum
mentions in all four arms. A second topic, 4453608822608877390, retained
596 competitor mentions in both A arms. On the measured prompt, Optum's own
mention was 0/0 as primary and 1/1 as competitor. Thus changed primary or union
totals are not being used as competitor-scope proof.

An independent UHC check corroborated the source result: its own-domain row
gapMentions stayed 13,979 / 13,979 with Optum primary. Standalone UHC mentions
changed 70,848 / 68,902 and owned source URLs 3,916 / 2,651.

**Evidence limits:** high certainty for these observed RPCs/data, not a universal
all-market/all-date guarantee. GapSourceDomains, GapSourceDomainsTotals,
GapTopics, GapTopicsTotals, GapPrompts and GapPromptsTotals were each called
directly. The legacy source-opportunities metric stage uses the same source
RPCs; its separate TopBrandsByDomain competitor-discovery step was not canaried.
Exports use separate artifact-producing RPCs and were not called under
read-only authorization: live export behavior remains **unverified**. Their
nested request parity is checked locally. Unit tests prove payload separation,
not the vendor algorithm. No claim is made that every automatically discovered
competitor domain is correct.

### Rollout ordering

Merge and deploy the backend PR first. The UI PR depends on that deployment.
The backend must not be rolled back while the UI still sends explicit scope;
revert/disable the UI behavior first if rollback is necessary.

## Dependencies

### External Dependencies

- Existing Semrush OAuth/gRPC integration and its current SDK; no new dependencies.

### Internal Dependencies

- Coordinator approval and UI request/error handling alignment.
- Shared product-level documentation, if needed, remains coordinator-owned.

## Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|------|------------|--------|------------|
| Helper re-infers DOMAIN for an apex site-only target | High | High | Pass resolved pair; test month totals and opportunity fan-out. |
| Path-only guards miss bare-host explicit scope | High | High | Guard resolved scope; zero-RPC tests for every unsupported route. |
| Scope differs between lists/totals/exports or retry paths | Medium | High | Parameterized outbound payload assertions across the endpoint inventory. |
| Proto wording differs from real behavior | Confirmed | Medium | Preserve dated live evidence; repeat read-only canary before release. |
| Site-only mistaken for literal apex-only | Medium | Medium | Explicitly document retained www in OpenAPI and UI contract. |

## Open Questions

None blocking implementation. Deployment and UI integration verification remain
coordinator-owned gates. The Stage 3 no-push/no-PR instruction was superseded by
the user-approved delivery and review-fix stages; deployment remains gated.

## References

- LLMO-9733 and accepted read-only Semrush verification in the coordinator session.
- Related background: mysticat-architecture/products/llmo/subdomain-aivisibility-e2e-fix.md.
- Documentation placement: mysticat-architecture/DOCUMENTATION-GUIDE.md.
- Existing source evidence is UNINDEXED because Scout is unavailable for this worktree.

## Revision History

| Date | Author | Changes |
|------|--------|---------|
| 2026-11-11 | Char | Draft implementation grounding and approval gates; no code changes. |
| 2026-11-11 | Char | User approval, agreed UI deviations, canary decisions, runtime diagnosis, and validated backend implementation. |

## Shipping Grounding

- `banner_exemption = no`
- `exemption_reason = N/A`
- Link this spec in the PR's Spec field. This behavior/API-contract change is
  non-trivial and must not suppress the grounding-review banner by exemption.
