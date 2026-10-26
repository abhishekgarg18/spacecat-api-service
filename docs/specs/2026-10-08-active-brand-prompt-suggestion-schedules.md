# Active-Brand Prompt-Suggestion Schedule Provisioning - spacecat-api-service

**Date:** 2026-10-08
**Updated:** 2026-10-23 (LLMO-8405 API adoption and consolidated automatic-selection flag).
**Scope:** API implementation and acceptance contract.
**Supersedes:** [Prompt-Suggestion Schedules at Onboarding](2026-07-16-prompt-suggestion-schedules-onboarding.md).

This document is the authoritative API spec for prompt-suggestion provisioning.
The superseded onboarding spec is historical, not a current implementation
contract. Eligibility, execution intent and caller coverage are governed by
this document.

## Outcome

The durable outcome is a DRS recurring schedule for each applicable provider on
an active brand's primary site. Brandalf/base-URL generation and prompt-suggestion
provisioning are independently attempted.

| Provider | Cadence | Applicability |
|---|---|---|
| `prompt_generation_semrush` | `twice_monthly` | Eligible primary site |
| `prompt_generation_agentic_traffic` | `twice_monthly` | Eligible primary site |
| `prompt_generation_synthetic_personas` | `quarterly` | Eligible primary site |

## Persisted identity and eligibility

Recurring provisioning requires a persisted active brand whose authoritative
`brands.site_id` belongs to the brand's organization. Secondary `brand_sites`
associations are not targets. The primary site's valid PAID LLMO entitlement is
resolved through `TierClient.checkValidEntitlement()`; site enrollment is not
required.

All three providers are provisioned independently of CDN configuration.
Registration does not read S3 LLMO configuration. Agentic schedules exist before
CDN setup, and legacy no-brand onboarding submits agentic trial jobs without a
CDN prerequisite. Explicit-brand trial submissions remain blocked as described
below.
DRS owns provider execution and runtime enablement.

## API implementation

`src/support/prompt-suggestion-schedules.js` owns the provider/cadence table, the
primary-site guard and per-provider outcomes. Operational failures are logged and
returned per provider, never thrown into brand-creation compensation.

Provisioning callers:

- V2 onboarding (bounded by `SCHEDULE_REGISTRATION_TIMEOUT_MS`).
- Standard first activation (`POST .../brands/{brandId}/activate` on a pending
  brand), independently of `generatePrompts`, preserving that selected brand UUID.
- The trial-to-paid site entitlement reaction.
- The per-site manual provisioning endpoint
  (`POST /sites/{siteId}/prompt-suggestion-schedules`), used by the fulfillment
  worker for new paid provisions.

Brand create, PATCH, status transitions, already-active activate retries and the
Serenity activation routes do not call DRS for prompt-suggestion schedules, so
those routes carry no DRS latency. Missing registrations on brands activated
through those routes are covered by the manual endpoint, the DRS A8 audit and
`scripts/reconcile-prompt-suggestion-schedules.mjs`.

All paying callers share the active-primary guard: a PAID site is provisioned only
when an active brand in its organization has that site as `brands.site_id`.
Without a selector, a site without one is skipped with `no-active-primary-brand`.
An explicit missing/inactive brand or mismatched primary site instead returns
failed provider outcomes with `brand_target_invalid` or
`brand_target_site_mismatch`, upstream status 422 and no fallback.

An onboarding skip caused by a missing active primary brand is required-work
failure unless the initial brand write intentionally skipped a different-primary
name collision or a known pending Serenity brand awaiting its activation route.
The returned onboarding outcome retains the skip reason. A known pending
Serenity brand produces an informational activation message, not a failed-work
warning. Brand/feature-flag lookup failures remain operational warnings.

## DRS request and retry contract

`DRS_EXPLICIT_BRAND_SCHEDULES` is a default-off environment flag, consolidating
the automatic paid-primary selection from
[API PR 218](https://github.com/Adobe-AEM-Sites/spacecat-api-service/pull/218)
into [API PR 214](https://github.com/Adobe-AEM-Sites/spacecat-api-service/pull/214).
Unset/non-true values preserve no-selector requests. When true (case-insensitive,
trimmed), no-selector PAID calls select the active primary brand and use the same
canonical execution-target and unique-primary checks as explicit callers. A
lookup/admission failure never falls back to a legacy request. Explicit
operator/activation selectors are preserved whether the flag is on or off;
legacy no-brand trial one-shots remain unchanged.

The flag does not enable shared/linked execution, explicit trials or strict
queued provenance: client `1.18.0` sends `brand_id`, not the separate
`target_contract=explicit_brand_v1` opt-in. Deployed DRS compatibility, human
review and live qualification remain gates before enabling it. Unsetting the
flag, updating secrets and allowing Lambda cold starts rolls back automatic
selection only; it does not strip explicit selectors or cancel accepted work.
The independent
[audit-worker PR 59](https://github.com/Adobe-AEM-Sites/spacecat-audit-worker/pull/59)
consumes the same published client and does not block this API source landing.

The API consumes the published
`@adobe-aem-sites/spacecat-shared-drs-client@1.18.0`; it does not implement a
second client or identity resolver. Explicit-brand callers validate their
selected UUID with the existing execution-target helper and pass `brandId` to
generic `createSchedule`, which sends top-level `brand_id`. The manual endpoint
accepts optional `{ brandId }`; invalid UUID syntax, including null or non-string
values, returns HTTP 400. The operator script's `--brand-id` requires exactly
one site and never treats a list row as authoritative admission.
It uses the validated canonical brand UUID on writes and ignores unrelated
site-level pipelines when inspecting coverage. A relevant prompt-suggestion row
without site/brand identity remains an ambiguous legacy target: the script stops
without a POST rather than guessing a migration. Use the explicitly targeted API
path for owner-approved supersession after verifying the deployed DRS contract.
The explicit CLI target read is identity-only, so its summary marks Semrush
provisioning as not checked rather than inferring a missing workspace. Legacy
mode retains the existing provisioned/unprovisioned Semrush diagnostic.

Recurring calls use `enableBrandPresence: false`,
`providerParameters[provider].site_id` and `triggerImmediately: true`.
Persisted disabled/suppressed intent is preserved: reconciliation never enables,
replaces or triggers a sibling schedule. Shared/linked-site execution remains
rejected; there is no sibling fallback or automatic fan-out.

An explicit-brand 2xx response requires matching persisted schedule site/brand
evidence, explicit enabled state, well-formed suppression when present, and
consistent `created`, `existing` or `suppressed` admission. Missing schedule
evidence can require read-back; a bare
409 is not admission. Legacy 409 read-back may omit admission only as supported
by the released client. Schedule existence and saved configuration flags are
not authoritative brand admission or suppression.

DRS can acknowledge initial jobs when creating an enabled, unsuppressed
schedule. An idempotent repeat returns the existing schedule without another
run. A request to trigger is not proof that DRS accepted jobs: the API preserves
the returned trigger outcome and job acknowledgements separately.
The released client also exposes `superseded` for legacy-to-brand replacement
in place. Such a result reports `already-existed` plus `superseded: true`, not
`created`; CLI summaries count superseded schedules separately. Disabled and
suppressed intent and all acknowledged jobs remain visible. Fixture tests do not
prove deployed mixed legacy/explicit deduplication or replacement-trigger behavior.

| Caller | PAID primary | Trial/non-paying |
|---|---|---|
| V2 onboarding (no selector) | Register schedules; flag selects validated primary when enabled | Submit legacy one-shot jobs, unaffected by flag |
| Standard first activation (explicit brand) | Register schedules for the selected brand (request immediate first run on creation) | Reject before submitting jobs |
| Trial-to-paid site entitlement reaction | Register schedules; flag selects validated primary when enabled | Not invoked |
| Manual provisioning endpoint (optional explicit brand) | Preserve explicit selector; otherwise flag controls automatic primary selection | Skip (`not-paying`); no jobs |

DRS derives tenant identity, deterministic schedule identity and runtime cron. API
callers supply cadence labels, not raw cron or tenant identities.

Each provider is attempted independently. Deterministic identity/admission
rejections fail closed; transient pre-submit identity lookups retain their retry
classification. Post-submit client/transport failures can follow accepted work,
so explicit-brand failures are not automatically retried. Verify accepted jobs
before any replay. An accepted initial job does not prove successful scheduled
output, and client rejection after submission does not prove that nothing ran.

Legacy no-brand non-paying onboarding uses one-shot `submitJob` calls with no
recurring schedules; `submitJob` is not idempotent, so the manual endpoint and
the entitlement reaction never submit them. Standard first activation now
preserves its explicit selector and rejects trial runs with
`brand_target_consumer_unsupported` rather than silently dropping the brand.
That terminal policy rejection precedes target lookups, so a transient identity
outage cannot incorrectly make unsupported trial work retryable.
V2 onboarding's tier lookup is bounded by `TIER_LOOKUP_TIMEOUT_MS`, defaulting
to trial on timeout. Standard explicit-brand activation and the manual endpoint
require a successful tier lookup: an activation lookup failure yields per-provider
`llmo_tier_lookup_failed`, `upstreamStatus: 503`, `retryable: true` and
`executionUncertain: false`, without registering schedules or treating the site as
trial. The activation itself remains HTTP 200 and independent brand-profile work
continues. Missing entitlement is distinct from a thrown lookup failure.

The same failed tier read also skips weekly brand-presence scheduling and its
prompt-count lookup, rather than guessing FREE_TRIAL. Activation reports
`brandPresenceScheduleError: llmo_tier_lookup_failed`; the operator alert names
both omitted scheduling paths and the original tier failure. Previously
submitted prompt-generation jobs remain accepted. Prompt `retryable: true`
means recovery after tier restoration using
`POST /sites/{baseSiteId}/prompt-suggestion-schedules` with the same `{brandId}`,
not replaying activation: already-active activation returns before side effects.
That endpoint does not recover brand-presence schedules. There is no
brand-presence recovery route in this API; its service owner must reconcile
that omission after verifying tier/target/state using the existing DRS
`createBrandPresenceSchedule` operation. Do not demote/re-activate the brand or
assume the prompt endpoint recovered weekly monitoring. This operational gap
requires human API/DRS review before exposure.

Activation alerts distinguish committed activation from scheduling completion.
Any `failed`, `partial` or `trigger-failed` prompt outcome warns with provider and safe
code/status evidence, including an intentional PAID shared-target block; it is
not hidden by a green activation alert. A tier outage logs its original error
once rather than repeating it with a false trial classification.
Expected unsupported target/tier blocks say "blocked by policy" in that warning
alert, rather than "failed". Partial execution, trigger failures and independent
side-effect errors retain failure wording and accepted-work recovery guidance.

## Response contract

`results` / `promptSuggestionSchedules` contain provider outcomes: `created`,
`already-existed`, `submitted` for legacy trial jobs, `disabled`, `suppressed`,
`partial`, `trigger-failed`, or `failed` with a sanitized error.
Recurring results retain `scheduleId`, `alreadyExisted`, `superseded`, `enabled`,
`suppressed`, `triggered`, `triggerOutcome`, `triggeredJobs` and `triggerError`
when supplied by the client. Public job acknowledgements are projected to
`job_id` when present; an acknowledgement with no ID remains an empty object so
the accepted count is not silently reduced. `triggerError` is the safe indicator
`trigger_failed` or null, never raw upstream text; raw diagnostics are capped at
500 characters in server logs. The API selects these fields explicitly instead
of forwarding future client fields. Released trigger outcomes are `not_requested`,
`triggered`, `skipped_disabled`, `skipped_suppressed`, `trigger_failed` and
`not_triggered`.

Accepted jobs plus a trigger error report `partial`, retain the accepted jobs,
and fail the aggregate. An error without accepted jobs reports `trigger-failed`
unless authoritative suppression/disabled evidence establishes a skipped run;
that skip takes precedence as in the released client.
Execution reported against disabled/suppressed state fails with
`execution-state-conflict`; it is not reported as a successful skip.
`allSucceeded` is false for `failed`, `partial` and `trigger-failed`, including
onboarding required-work and ABV degraded-work reporting. Disabled/suppressed
outcomes describe preserved schedule intent, not successful execution.

The manual endpoint keeps HTTP 200 for per-provider outcomes, including
deterministic target rejection and partial execution. Explicit trial activation
likewise retains HTTP 200 with per-provider `failed` / `submission-failed`,
`code: brand_target_consumer_unsupported`, `upstreamStatus: 409`,
`retryable: false` and `executionUncertain: false`, with no DRS job submission.
This expected block emits a warning, not per-provider errors or advice to verify
nonexistent accepted work.
Other explicit post-submit failures preserve any available schedule identity
and mark uncertain execution/non-retryability instead of implying a safe no-op.
This includes HTTP 422 from the schedule POST: this client does not establish an
atomic no-side-effects guarantee for that response, so the API does not infer one.

A whole-site skip (`not-paying`, `no-active-primary-brand`) reports
`skipped: true` with a `reason`;
a true aggregate with a skip reason is not schedule coverage.
The manual endpoint validates selector syntax before eligibility, but skips a
non-paying site before semantic brand-target validation; a skip admits no brand.

An unconfigured DRS client yields failed outcomes, not an empty successful
registration. Manual tier-lookup failures return HTTP 503 with
`code: llmo_tier_lookup_failed` and a safe message; they perform no provisioning
and are not reported as a non-paying skip. Unexpected failures retain the
endpoint's generic HTTP 500 response.

The fulfillment worker classifies every 2xx response from the manual endpoint as
provisioned without reading `skipped`, so a `no-active-primary-brand` skip is
announced as provisioned. Distinguishing it requires a fulfillment-worker change.

## Validation gates

- Unit cases cover persisted primary ownership, PAID eligibility without
  enrollment, CDN-independent provider coverage, failure isolation, idempotent
  retries and `triggerImmediately: true` on every recurring registration.
- Legacy no-brand onboarding cases prove paid schedules and trial one-shots.
  Standard first activation proves the selected UUID on the actual client wire,
  authoritative paid admission and explicit trial rejection without submission;
  the entitlement reaction and manual endpoint never submit one-shots.
- Actual-client reconciliation cases cover distinct brand/state evidence,
  created/existing schedules, disabled/suppressed intent, missing/mismatched
  evidence, legacy 409 read-back, accepted jobs, trigger failure, partial
  acceptance, transient lookups and absence of duplicate triggering.
- Manual tier failures assert the exact safe error contract and no provisioning
  before eligibility is known.
- Onboarding over a known pending Serenity brand retains its skip reason without
  a required-work failure; failed identity or Serenity-flag reads retain
  actionable warnings.
- The deployed artifact must be tied to the exact API revision exercised by
  live checks. A successful workflow job or review alone is not deployment proof.
- Live checks read actual DRS schedules and verify deterministic identities,
  cadence-derived cron, server-derived tenant ownership, all three providers, one
  immediate run per newly created schedule and none for an idempotent repeat.
- Owned validation schedules, entitlement and S3 configuration must be removed
  and their absence independently confirmed. When registration is uncertain,
  an absence snapshot alone is not completed cleanup.

For live DRS readback, `GET /schedules/{site_id}/{schedule_id}?include_jobs=true`
returns the record under `schedule` and execution counts under `jobs_summary`.
Enabled records use the string `"true"`; ownership is recorded as
`spacecat_org_id` and `brand_id`, not caller-supplied job metadata. Use fresh reads:
a cached empty listing does not establish absence while specific records remain
retrievable. Scheduled execution and resulting output require separate evidence.

Client-side verification can fail after DRS has queued jobs. It does not
establish durable server-owned provenance or enforce queued execution. Published
client adoption and local mock-backed tests do not complete strict runtime
enforcement or deployed acceptance. Service-owner deployment/readers evidence,
the separately owned LLMO-8352 DEV qualification and human API/DRS review remain
gates before exposing dependent paths. The LLMO-8296 strict runtime lane remains
separately owned; shared-site and explicit trial execution stay blocked here.
The upgrade from client 1.16.1 to 1.18.0 includes 1.17.0's brand-presence read-back
and brand-mismatch rejection. Standard activation calls brand-presence scheduling
before profile/prompt-suggestion side effects; a failure there still aborts the
remaining side effects, returns the already-committed activation as HTTP 200 and
alerts operators. Existing activation tests cover that short-circuit contract.
Confirm this reader compatibility alongside generic scheduling before rollout.

Roll out only after those service/readers gates are demonstrated for the
environment. Backout stops reconciliation/exposure and reverts the API adoption
and dependency pin together, preserving disabled/suppressed intent. Never drop
the selector, reinterpret strict work as legacy or re-enable suppressed work.
Verify already accepted jobs before replay; an API rollback does not cancel them.

## Exclusions

Synchronous schedule reconciliation on brand and Serenity lifecycle routes,
disabled/malformed legacy schedule repair, Trex repair, production retriggers,
former-primary or deactivation/downgrade cleanup, automatic CDN-write triggers,
periodic sweepers and queue-based reconciliation are not implemented by this
feature.
