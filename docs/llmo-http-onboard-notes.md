# LLMO onboarding: HTTP API and Slack command

This document summarizes **`POST /llmo/onboard`**, the Slack **`onboard-llmo`** command, and the shared onboarding steps.

---

## `POST /llmo/onboard` (high level)

- **Route:** `src/routes/index.js` → `llmoController.onboardCustomer` in `src/controllers/llmo/llmo.js`.
- **Access:** LLMO administrator only (`accessControlUtil.hasLlmoAdminCapability()`), plus the tier policy below (LLMO-8854).
- **Tier policy:** one decision from `authorizeLlmoOnboarding` (`src/controllers/llmo/llmo-onboarding.js`); `performLlmoOnboarding` refuses to run without it.
  - Admins (`hasAdminAccess()`) onboard as `OPERATOR`, with no tier check.
  - Everyone else onboards as `SELF_SERVE`: the org needs a PAID LLMO entitlement, or this is a non-paying org's **first** LLMO site. A second trial site returns **403**. The limit is re-checked after the enrollment is written (on the writer, across all of the org's LLMO entitlements), so concurrent requests cannot each enroll a site: a request that loses the race removes its own enrollment and returns a retryable **409**. Its `Site` row and any re-parenting already done stay (onboarding never does a full rollback).
  - An unreadable entitlement returns **503** (fail closed).
- **Body:** Object with required **`domain`** and **`brandName`**. Optional **`imsOrgId`** (Adobe IMS format): administrators only, unless it is the caller's own tenant; any other caller gets **403** before any org lookup or creation. If omitted, org is taken from JWT (`profile.tenants[0].id@AdobeOrg`).
- **Domain:** must be a plain https URL or bare host on a public registrable domain (`normalizePublicOnboardingURL`): IP literals, `localhost`, single-label names, reserved/internal TLDs, `http://`, userinfo, ports, queries, fragments and backslashes return **400**. `performLlmoOnboarding` applies the same check to every caller's base URL (Slack, ABV executor). CDN detection never probes a host that resolves to a non-public address.
- **Flow:**
  1. Resolve **`baseURL`** / **`dataFolder`**, then the authorization decision.
  2. **`validateSiteNotOnboarded`** (SharePoint folder + SpaceCat site/org checks).
  3. **`performLlmoOnboarding`** (see below).
  4. HTTP path: **`triggerBrandProfileAgent`** (best-effort; failures logged, response still 200 when onboarding succeeded).

---

## Slack: `onboard-llmo` command

- **Command:** `src/support/slack/commands/llmo-onboard.js` (phrase: **`onboard-llmo`**).
- **Usage:** `onboard-llmo <site url> [brandId:UUID]`
- **Flow:**
  1. User runs the command → bot posts a **Start Onboarding** button (or alternate actions if the site is already onboarded with LLMO brand).
  2. **Start Onboarding** → action **`start_llmo_onboarding`** → `src/support/slack/actions/onboard-llmo-modal.js` → **`startLLMOOnboarding`**.
  3. Modal opens (**`fullOnboardingModal`** for a net-new SpaceCat site, **`elmoOnboardingModal`** if a site already exists). **`private_metadata`** includes **`brandURL`**.
  4. On submit → **`onboardLLMOModal`** → **`onboardSite`** → **`performLlmoOnboarding`**.
- **Button `value`:** New sites use **`{ "brandURL": "<url>" }`**; existing sites also retain **`siteId`**, **`organizationId`** and any explicit **`brandId`** selector. **`parseStartLlmoOnboardingButtonValue`** in **`onboard-llmo-modal.js`** also accepts legacy **plain URL** strings (no JSON) for older messages.

### Brand targeting and current exposure gate (LLMO-8404)

Existing-site buttons retain the canonical `siteId`, `organizationId` and any
explicit `brandId` selector. The command only presents options, using the site's
LLMO configuration to determine whether it is already onboarded; it does not
perform brand admission. Add Entitlements and Update IMS Org remain available
for configured sites with shared or non-active brands, without changing their
existing authorization or organization-reassignment checks. Displaying the menu
does not admit an audit/default mutation.

Onboarding/default actions validate the live canonical site, organization and
brand target. Bound-brand full onboarding refuses before opening a modal, whether
the UUID was explicitly selected or implicitly resolved. Existing unbound-site
modals retain site/organization identity. Old modal submissions revalidate live
identity and refuse bound-brand activation even when their UUID is omitted.
A stale button cannot select a sibling after deletion, detachment or organization
reassignment. URL-only ambiguity requires explicit selection at the action boundary.

The API still has **site-wide audit configuration**, not an authoritative
per-brand enrollment/suppression mutation interface. Shared or linked brand
execution therefore remains **rejected before audit/default/Claims flag writes**,
even with an explicit UUID. Re-enable Defaults is visibly a legacy site-wide
operation for admitted unshared/unbound targets, not per-brand scheduler admission.
Affected single-audit, CSV, profile and `all` disables share the same admission
primitive and preflight each site's entire batch before changing any handler.
Genuine site-only audits and the current site-only ASO profiles remain independent
of brand storage. A supplied `brandId:` must still be a syntactically valid UUID;
it does not turn a site-only audit into a per-brand mutation.
`wikipedia-analysis` is classified as offsite work by the existing audit dispatch
taxonomy despite its presence in the current `SITE_ONLY_AUDITS` list; it must
not bypass this Slack configuration guard.

Explicit selected-brand full onboarding is also blocked before the legacy
name-based brand activation path. This applies to implicit bound brands too:
UUID provenance cannot make name-based activation safe. For a site with a brand
row but no LLMO config, the menu offers only Start Onboarding. An active unshared
brand receives the UUID-aware activation refusal and service-owner recovery advice
before a modal opens. Pending/inactive brands fail the active-primary check;
shared sites require explicit selection and then still fail the shared-consumer
guard. These refusals open no modal and make no changes. Specifying a UUID does
not make full onboarding supported; contact the service owner rather than retrying.
This is an accurate refusal, not restored onboarding. Re-enable Defaults is not
available in that menu and does not complete config or entitlement setup; it is
not a recovery path for partial onboarding. New-site and unbound legacy onboarding
retain their flow. Profile
workflow UUID/writeback behavior remains owned by the already merged LLMO-8406
implementation; this change does not duplicate it.

Claims changes persist the validated active organization/primary-site brand
flag, recheck admission, then update the legacy site gate. These writes are **not
atomic**. A failed/unconfirmed write reports which step committed or was not
attempted, with same-UUID recovery advice; neither saved configuration nor queue
acceptance proves execution. Default failures likewise distinguish persisted audit
configuration from unconfirmed import/site saves. No DRS schedule is recreated,
enabled, unsuppressed or triggered by this slice.

UUID-targeted Claims lookups exclude deleted and `NULL` lifecycle-status rows.
A `NULL` status can therefore report `Active brand primary site not found`
before canonical admission; this does not prove that the brand is absent.
Ask the service owner to verify lifecycle state; this command does not repair it.

The audit command recognizes the `brandId:` prefix case-insensitively. CSV
audit/profile operations reject it with usage feedback before download or mutation
rather than ignoring a selector that cannot identify every CSV row.

Shared/non-active brand-scoped disables remain refused: changing the legacy
site-wide handler could stop sibling B as well as A. Claims flag writes retain the active
predicate, so clearing pending/inactive flags requires the missing lifecycle
mutation contract, not an unscoped Slack override. Reactivation must not be treated
as proof that those persisted flags were cleared.

These guarded Slack full-onboarding boundaries intentionally differ from the
existing `POST /llmo/onboard` path until UUID-aware activation is agreed. This
document records the bounded operator contract, not independent approval of that
future interface. Do not route a refused Slack operation through HTTP as a bypass.
The conditional Claims write and post-write admission recheck do not eliminate
the concurrent-membership race.

### Release and qualification checklist (not operator capabilities)

- [ ] An owner-approved incident procedure for shared-site disables; no out-of-band
  kill switch is introduced or qualified here.
- [ ] Transactional admission, human DB/SRE acceptance, contention/deadline proof,
  equipped `plpgsql_check` and successor deployment.
- [ ] Enabling/disabling shared A while B runs, authoritative disabled/
  suppressed schedule admission, and shared onboarding defaults require the agreed
  Claims/default enrollment mutation interface and version-qualified DRS,
  dispatcher and worker proof. Generic prompt scheduling stays with LLMO-8405
  (API214); strict queued admission stays with LLMO-8296 (DRS3505).
- [ ] LLMO-8351/8337 integration and LLMO-8352 deployed DEV/rollout qualification,
  including before/after schedule IDs, cadence, disabled/suppressed state and
  accepted job identities.

Local command/action tests use the real installed PostgREST client and storage
queries against intercepted HTTP responses, plus site/config persistence fakes.
They prove API-side targeting/rejection and truthful reporting, **not deployed
sibling isolation**. The released generic client alone does not provide per-brand
audit configuration. Do not remove consumer/sharing guards, activate sharing or
expose classic-dependent shared sites under this change. No deployment or production
mutation is included.

Backout must retain restrictive admission and persisted disabled/suppressed state.
Stop exposure on sibling effects, conflicting identity or unconfirmed admission;
never recover by selecting another sibling or manually toggling a shared site.

---

## Key steps inside `performLlmoOnboarding`

| Step | What it does |
|------|----------------|
| Org / site | **`createOrFindOrganization`**, **`resolveLlmoOnboardingMode`**, **`createOrFindSite`**, **`createEntitlementAndEnrollment`**. |
| SharePoint | **`copyFilesToSharepoint`**: creates **`/sites/elmo-ui-data/{dataFolder}/`** if needed; copies **`template/query-index.xlsx`** → **`{dataFolder}/query-index.xlsx`**. |
| Publish trigger | **`enqueueLlmoOnboardingPublish`**: SQS message **`trigger:llmo-onboarding-publish`** with **`siteId`** + **`auditContext.dataFolder`**. Audit worker calls **`publishToAdminHlx`** for **`{dataFolder}/query-index.json`** on Helix admin preview + live (`project-elmo-ui-data`). Enqueue failure is logged only. |
| Helix query config | **`updateIndexConfig`**: commits an entry to **`helix-query.yaml`** in **`adobe/project-elmo-ui-data`** (`main` in prod, **`onboarding-bot-dev`** otherwise). New entries explicitly define `properties.lastModified` with `select: none` and `parseTimestamp(headers['last-modified'], 'ddd, DD MMM YYYY hh:mm:ss GMT')`, rather than inheriting `*default`; the folder's `include` and `target` are unchanged. Existing entries are skipped, not migrated. **Always runs as part of onboarding** (see LLMO-7141 note below). |
| Rest | Enable audits/imports, LLMO brand + data folder on site config, optional **`overrideBaseURL`**, v2 customer config / Brandalf / DRS jobs as applicable, **`triggerAudits`**, DRS prompt generation, etc. |

Offboarding and other paths reuse **`validateSiteNotOnboarded`** / **`performLlmoOnboarding`** patterns (e.g. Slack modal) where noted in code.

---

## History: removal of `temp-onboarding` (LLMO-7141)

Removed as a durable follow-up to LLMO-6320, which has the full incident writeup (root cause,
affected customer sites, and the bug class this flag caused).

LLMO-4024 (PR #2098, 2026-04-01) introduced a **`temp-onboarding`** flag (HTTP body field, and
**`--skip-helix-query`** / **`--temp-onboarding`** Slack flags) that let onboarding skip the
**`updateIndexConfig`** step entirely, leaving a site's dataFolder unregistered in
**`helix-query.yaml`**. It was a workaround for a 2026-03-19 Helix bulk-indexing capacity
incident above ~1,000 index definitions.

That capacity issue was fixed by the Helix team the same day, and Helix confirmed there is no
hard limit — `helix-query.yaml` is now well past 1,783 definitions with no recurrence. The skip
flag turned out to be the root cause of the entire LLMO-6320 bug class: every site onboarded
with the flag never got its index registered and was never reliably backfilled, causing real
customer sites (some paying) to go dark in LLMO dashboards for months.

The flag was removed entirely (LLMO-7141): registration via **`updateIndexConfig`** now always
runs unconditionally as part of **`performLlmoOnboarding`**, for both the HTTP and Slack
onboarding paths. There is no remaining way to skip it.

---

## References in repo

- HTTP controller: `src/controllers/llmo/llmo.js` (`onboardCustomer`).
- Onboarding logic: `src/controllers/llmo/llmo-onboarding.js` (`performLlmoOnboarding`, `updateIndexConfig`, `copyFilesToSharepoint`, `enqueueLlmoOnboardingPublish`).
- Slack command: `src/support/slack/commands/llmo-onboard.js`.
- Slack modal / **`onboardSite`**: `src/support/slack/actions/onboard-llmo-modal.js`.
- Audit worker handler: `spacecat-audit-worker` → `trigger:llmo-onboarding-publish` → `publishToAdminHlx`.
