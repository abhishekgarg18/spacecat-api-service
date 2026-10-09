# Active-Brand Prompt-Suggestion Schedule Provisioning - spacecat-api-service

**Date:** 2026-10-08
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
CDN setup, and onboarding submits agentic trial jobs without a CDN prerequisite.
DRS owns provider execution and runtime enablement.

## API implementation

`src/support/prompt-suggestion-schedules.js` owns the provider/cadence table, the
primary-site guard and per-provider outcomes. Operational failures are logged and
returned per provider, never thrown into brand-creation compensation.

Provisioning callers:

- V2 onboarding (bounded by `SCHEDULE_REGISTRATION_TIMEOUT_MS`).
- Standard first activation (`POST .../brands/{brandId}/activate` on a pending
  brand), independently of `generatePrompts`.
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
A site without one is skipped with `no-active-primary-brand`.

An onboarding skip caused by a missing active primary brand is required-work
failure unless the initial brand write intentionally skipped a different-primary
name collision or a known pending Serenity brand awaiting its activation route.
The returned onboarding outcome retains the skip reason. A known pending
Serenity brand produces an informational activation message, not a failed-work
warning. Brand/feature-flag lookup failures remain operational warnings.

## DRS request and retry contract

Recurring calls use `enableBrandPresence: false`,
`providerParameters[provider].site_id` and `triggerImmediately: true`. DRS runs a
schedule immediately only when it creates it; its deterministic duplicate-schedule
path returns the existing schedule without another run. Every new PAID schedule
therefore gets a first run, and retries never replay it.

| Caller | PAID primary | Trial/non-paying |
|---|---|---|
| V2 onboarding and standard first activation | Register schedules (immediate first run on creation) | Submit one-shot jobs |
| Trial-to-paid site entitlement reaction | Register schedules (immediate first run on creation) | Not invoked |
| Manual provisioning endpoint | Register schedules (immediate first run on creation) | Skip (`not-paying`); no jobs |

DRS derives tenant identity, deterministic schedule identity and runtime cron. API
callers supply cadence labels, not raw cron or tenant identities.

Each provider is attempted independently. A retry reuses successful registrations
and fills missing ones without duplicate schedules. An accepted initial job does
not prove registration or successful scheduled output.

Non-paying onboarding and standard first activation use one-shot `submitJob`
calls with no recurring schedules; `submitJob` is not idempotent, so the manual
endpoint and the entitlement reaction never submit them. V2 onboarding's tier
lookup is bounded by `TIER_LOOKUP_TIMEOUT_MS`, defaulting to trial on timeout. The
manual endpoint requires a successful tier lookup.

## Response contract

`results` / `promptSuggestionSchedules` contain provider outcomes: `created`,
`already-existed`, `submitted` for trial jobs, or `failed` with a sanitized error.
`allSucceeded` is false for operational or provider failures. A whole-site skip
(`not-paying`, `no-active-primary-brand`) reports `skipped: true` with a `reason`;
a true aggregate with a skip reason is not schedule coverage.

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
- Onboarding and standard first-activation cases prove paid schedules and trial
  one-shots; the entitlement reaction and manual endpoint never submit one-shots.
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

## Exclusions

Synchronous schedule reconciliation on brand and Serenity lifecycle routes,
disabled/malformed legacy schedule repair, Trex repair, production retriggers,
former-primary or deactivation/downgrade cleanup, automatic CDN-write triggers,
periodic sweepers and queue-based reconciliation are not implemented by this
feature.
