# ADR-011 implementation proposal: Site-brand discovery collection authorization

**Status: PROPOSED; human architecture/auth approval required before merge.**
This service-local note records the implementation and requested exception, not
an accepted change to the platform authorization model.

## Grounding and approval boundary

The authoritative
[secondary-resource ADR](https://github.com/Adobe-AEM-Sites/mysticat-architecture/blob/main/platform/decisions/facs-wrapper-secondary-resource-param.md)
requires the wrapper to grant a resolved site resource only when a related brand
passes the state-layer capability check. Its resolved-secondary case does not
consult the controller; only the no-secondary case defers. Therefore the
discovery implementation is a proposed collection-specific exception, not
existing ADR compliance. The platform deciders and API/FACS owners must approve
the exception before merge; no architecture-repository edit or approval is
claimed here.

This implements the discovery/identity slice of
[LLMO-8295](https://jira.corp.adobe.com/browse/LLMO-8295) required by
[LLMO-8308](https://jira.corp.adobe.com/browse/LLMO-8308). It introduces no
API-side fan-out, sharing migration or change to other site endpoints.

## Approval record

Before merge, record explicit signoff from named platform deciders and API/FACS
owners in [PR 151](https://github.com/Adobe-AEM-Sites/spacecat-api-service/pull/151).
The signoff must identify the reviewed ADR revision and cover collection deferral,
zero-grant admission to 200/404 responses, cardinality-only 409 disclosure and
organization/site status distinctions. Link that evidence from this note and
LLMO-8295 before updating the status for the approved scope. This note records no
such human approval; PROPOSED and the merge gate remain in force.

## Exact service implementation boundary

`SITE_BRAND_DISCOVERY_ROUTES` in `src/utils/site-brand-discovery-routes.js` is a frozen declaration
used for registration and matched with the existing route matcher by
`src/support/facs-secondary-resolvers.js`. Both import the leaf declaration;
the resolver derives parameter names from the declared paths with `extractParamNames`.
Tests pin each handler, its parameters,
and the S2S/FACS classifications:

| Route | BrandsController handler |
|-------|--------------------------|
| `GET /v2/orgs/:spaceCatId/sites/:siteId/brand` | `getBrandForOrgSite` |
| `GET /v2/orgs/:spaceCatId/sites/:siteId/brands` | `getBrandsForOrgSite` |

Only LLMO `llmo/can_view` checks on those declared routes use collection deferral.
Method normalization follows the router. Other paths, methods, products and
capabilities retain the existing any-related-brand predicate. A route or handler
change must update the declaration and drift tests; a matching URL alone is not
an approved exception.

The resolver-side collection branch is a stopgap for these two routes, not a
pattern to copy. Before a third collection route needs this admission policy,
require a reviewed declarative collection-authorization marker in the route map
and corresponding wrapper handling, rather than another resolver-specific
branch. That transition must preserve organization/site checks and complete
per-brand filtering; it is not implemented or preapproved by this exception.

The owned secondary resolver records the FACS scope in `context.attributes.facs`
and returns admission to the handler. This is not a grant to any candidate brand.
`readSiteBrands` checks UUIDs, organization access and site existence/ownership,
requires storage, then reads the complete active-primary owner set from
`brands.site_id` scoped by organization. Citation and mirror relationships cannot
establish identity. A valid empty set can return a truthful plural empty envelope.

Both handlers call `filterViewableBrands` with `requireComplete: true`. When FACS
filtering is required, complete candidate-scoped state-layer reads determine which
brand objects can be returned. Unsupported group cardinality and incomplete or
failed reads remain explicit errors; admission must never mean returning an
unfiltered collection. Existing org-wide/internal authorization fast paths remain
unchanged. The organization brand-list handler does not opt in to this complete
mode and preserves its legacy bounded visibility contract.

**Failure posture:** identity, tenant access and collection visibility fail
closed; middleware admission defers rather than grants brand access. Diagnostic
causes remain internal with fixed public discovery errors. Routine deferral is
debug-level. Deprecation usage telemetry alone fails open with an explicit warning.

The discovery catch allows only the documented typed 409
`brand_site_ambiguous` from the singular primary-storage lookup and credential
group-limit outcomes. Matching status/code on visibility, configuration or plural
lookup failures does not establish ambiguity. Their public messages
are constructed at the boundary, not copied from caught errors. All other thrown
errors, including errors carrying a status, return HTTP 500 with the fixed public
message `Failed to resolve brand for site`, without an arbitrary error code.
Direct validation, authorization, not-found and unavailable-client responses
remain unchanged. Outside discovery, the local Brands mapper returns HTTP 500
with the fixed `Internal server error` message in both body and `x-error` for
status-less failures, keeping provider text private. Its typed-status and Semrush
transport mappings remain unchanged; other controllers are not modified.

Original failures remain private and unmodified. Diagnostics retain one level of
cause detail, from `cause.error` or a plain-Error `cause`; they do not traverse
arbitrary cause chains. The scalar fields `error`, `status`, `code`, `reason`,
`detail`, `providerCode` and `flagName` accept strings or finite numbers;
discovery additionally logs `internalCode` under the same rules.
Numbers are normalized to strings; NaN, infinities and non-scalar objects are
omitted. Each scalar value is capped at 512 characters. `kind` records the thrown
value's `typeof`, with a distinct `null` marker; plain objects are not enumerated
or serialized. The separate `stack` field follows the rules below.

For non-group failures, private stack logging excludes the complete error-message
header before keeping only native-looking `    at ` frame lines within the named
`STACK_FRAME_MAX_LENGTH` budget of 2,048 characters. The larger frame budget
improves call-site retention but does not guarantee every deep frame survives.
Embedded frame-looking lines in a multiline message are excluded along with that
message; a long message cannot crowd out the real frames. A stack whose header
does not match the current error name/message is omitted with the fixed
`stackUnavailable: 'header-mismatch'` marker rather than guessing a boundary from
stale text. This deliberately favors privacy over retaining frames after message
enrichment. Missing, non-string and frameless stacks are omitted without falsely
reporting a mismatch; routine group-limit warnings also omit stacks.

Discovery and flag-aware Brand handlers use the shared bounded diagnostic-field
shape for every caught failure, not a flagName-dependent log shape. Flag identity,
provider cause and status are explicit optional fields. New flag-aware Brand
handlers should use the local `errorDiagnosticFields` formatter in
`src/controllers/brands.js`; this is not a cross-controller logging standard or a
migration of unrelated controller logs. Diagnostic formatting does not change
public mapping, while these handlers' private non-flag logs intentionally use
bounded fields rather than the original whole Error.
Null/undefined diagnostics remain safe and return the existing generic 500.
This is a per-field guard, not a bound on the entire log
payload, authentication of provider stack strings, or query/URL redaction.
Private-log access controls still apply.

## Credential group-limit status and error-code compatibility

The complete-read helper uses resource-neutral `facs_group_limit_exceeded`.
Site-brand discovery maps it to public `brand_discovery_group_limit_exceeded`,
retaining HTTP 500 and the fixed message
`Incomplete FACS group discovery: subject group limit exceeded` in the body and
`x-error`, independently of the caught error's message or status. This is a
deterministic credential-scope failure, not a provider outage: unchanged
credentials cannot resolve it. The discovery boundary logs it at WARN; actual
discovery/read failures remain ERROR. Diagnostic reason and provider detail are
logged explicitly and remain private.

Moving this group-limit response to an appropriate 4xx requires a separately
approved transition. Before changing the status, API/auth owners
must agree the exact status and compatibility/rollout plan with discovery
consumers, including LLMO-8308. Validate generated clients, status-based retries,
5xx alerts and credential remediation before rollout; generic 5xx retries must
not be treated as a remedy for this known code today. Stop or back out the status
transition if consumers retry incorrectly or reject the new response. A
separately reviewed compatible change must preserve the public code and response
shape unless an explicit migration is approved.

### Release criteria and transition triggers

Before the [LLMO-8308](https://jira.corp.adobe.com/browse/LLMO-8308) consumer
rollout, require an accepted named API-service transition owner, API/auth
approval of the status/compatibility plan, consumer acceptance of generated
clients/retries/remediation, and SRE evidence of deployed monitoring coverage.
The API-service owner maintains assignment and API-side evidence; SRE maintains
monitoring evidence; the consumer owner maintains rollout acceptance.
[LLMO-8295](https://jira.corp.adobe.com/browse/LLMO-8295) is the authoritative
gate/evidence record, linking consumer acceptance from LLMO-8308. Update this
ADR through review only when durable criteria or contracts change.

Review retry/SLO/alert effects even without observed group-limit events.
Automatic retries, an SLO charge or an operational alert for the known code
triggers expedited compatibility work and a recorded owner decision before
broadening rollout. HTTP 500 remains a 5xx despite WARN logging.

### Monitoring references and coverage criteria

Use the infrastructure source of the
[API gateway on-call dashboard](https://github.com/Adobe-AEM-Sites/spacecat-infrastructure/blob/main/modules/observability/splunk-dashboards/spacecat_oncall_api_gateway.xml)
and the exported Grafana
[alert definitions](https://github.com/Adobe-AEM-Sites/spacecat-infrastructure/blob/main/modules/observability/alerts/alert-rules-export.json)
as reference definitions, not evidence of deployment or coverage. ERROR-only
API Lambda panels omit credential-limit WARN events. A status-based CDN panel
or an `http_requests_total` 5xx rule must be checked against the actual deployed
API-service traffic/metric path; source presence alone does not prove paging.

Coverage must demonstrate both HTTP 500 and the known public/internal group
codes, with deployed rule/dashboard URLs and notification ownership in
LLMO-8295. Dashboard visibility is not paging evidence; an ERROR-only panel
cannot satisfy this gate.

`V2BrandDiscoveryError.code` is an optional open string, with the known group-limit
code documented as an example. Consumers must tolerate unknown codes and absent
codes; the error object still requires `message` and rejects additional fields.
This schema relaxation changes no runtime response, route admission or visibility
contract. Regenerate strict clients rather than adding new enum members that
could reject future server errors. The separate typed 409 ambiguity code remains
closed and unchanged.

## Singular identity and disclosure

The singular route retains its v2-mode gate and checks complete cardinality before
visibility: no owner or a unique inaccessible owner is 404; a unique visible owner
is 200; multiple owners are a WARNed 409 `brand_site_ambiguous` without candidates.
An organization-authorized caller who passes site checks can therefore learn that
multiple primary owners exist even with zero brand grants. This cardinality-only
disclosure is intentional under the approved identity contract and requires
human API/auth signoff before merge. That decision must also cover zero-grant
admission to plural empty-200/singular-404 responses instead of secondary 403,
and the controller's organization/site status distinctions. Empty plural
visibility is not evidence that the primary-owner set is empty.
Filtering first would let a restricted grant
misrepresent an ambiguous site as a unique identity.

## Compatibility with shared-site safeguards

The rebase onto main preserves its pre-vendor mutation guards. A site URL change
with multiple non-deleted primary owners returns 409 `shared_site_url_immutable`
before singular discovery runs, including when an owner is pending. That existing
response has no `x-error` header; the singular discovery ambiguity response remains
unchanged. Re-pointing a brand to an occupied target still returns 409
`siteUrlTaken` before vendor propagation or persistence, rather than relying on
the singular lookup to reject multiple active owners.

Flag-read causes remain private after the feature-flag helper sanitizes its
public message. Shared-site policy diagnostics retain the provider message in
the bounded `detail` field without changing fail-closed admission.

## Alternatives and regression gates

Reusing any-related-brand admission would reject genuine zero-owner discovery
with 403 and is not sufficient to filter sibling objects. Moving identity checks
after visibility violates the singular contract. A generic shared-wrapper
tri-state/defer mechanism is deferred; this PR neither modifies that package nor
extends the exception to unrelated routes.

Regression gates cover zero/one/two primary owners, naming/creation order,
org/site isolation, restricted sibling visibility, user/group grants, missing
storage and lookup failures, truncated pages and 101-group boundaries. The real
HTTP/PostgreSQL suite exercises the wrapper plus controller, not just helpers.
The route/handler/capability drift tests are mandatory for future modifications.

## Rollout and backout

`brands_base_site_unique` remains in place; shared-owner fixtures remove it only
inside the disposable test database and restore it afterward. Shared ownership
requires a separately approved migration and policy safeguards. Plural reads
are onboarding-mode independent; singular reads retain the v2 gate.

Before merge, obtain human architecture/auth approval of the collection exception
and cardinality disclosure. Before consumer rollout, verify the customer-scoped
service identity and all relevant sibling grants in an approved environment.
Track discovery failures, ambiguous legacy calls and wrong-brand execution.
Stop rollout on candidate leakage, silent partial discovery or wrong-brand work.
No production monitoring or deployment evidence is claimed by local tests.

Back out a rejected exception by stopping discovery consumers and shared-owner
enablement, then removing its resolver/route wiring with a reviewed compatible
API change. Do not restore first-owner inference while shared primary bindings
exist. Prefer explicit `(siteId, brandId)` consumer identity and remove singular
discovery only after the documented migration and usage-observation gates.
