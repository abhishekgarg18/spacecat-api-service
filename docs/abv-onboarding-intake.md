# ABV FREE_TRIAL Onboarding — Fact Intake (operator note)

Server-to-server intake that lets the **Brand Experience Provisioner (BEP)** start ABV
FREE_TRIAL onboarding by POSTing an `org-provisioned` fact. The route validates the fact,
re-verifies the admin claim, acks `202`, and async-invokes a dedicated executor Lambda that
runs today's Brandalf/LLMO onboarding off the request path and pushes one completion back to
BEP.

- **Jira:** [SITES-52547](https://jira.corp.adobe.com/browse/SITES-52547)
  (BEP endpoint: [SITES-51996](https://jira.corp.adobe.com/browse/SITES-51996))
- **Implementation plan:** [`docs/plans/2026-09-26-abv-onboarding-backend-implementation-plan.md`](plans/2026-09-26-abv-onboarding-backend-implementation-plan.md)

## Contracts

| Surface | Where |
|---|---|
| Intake API (OpenAPI) | [`docs/openapi/event-api.yaml`](openapi/event-api.yaml) → `intake-abv-onboarding` |
| Fact envelope (A1) — `com.adobe.bep.org-provisioned`, `specVersion` `1.0` | [`src/support/abv-onboarding/fact.js`](../src/support/abv-onboarding/fact.js) |
| Completion signal (A4) — `POST {BEP_ONBOARDING_COMPLETE_URL}/provisioning/onboarding-complete` | [`src/support/abv-onboarding/completion.js`](../src/support/abv-onboarding/completion.js) |
| A5 admin re-verification (spec §7) | [`src/support/abv-onboarding/a5.js`](../src/support/abv-onboarding/a5.js) |

## Request path

`POST /event/abv-onboarding`

1. **Auth (Layer 1, `s2sAuthWrapper`)** — a SpaceCat S2S consumer JWT whose Consumer record
   holds the **`organization:create`** capability (`routes/required-capabilities.js`).
2. **Authorization (Layer 2, controller)** — capability re-checked with **no admin bypass**
   (user AND admin tokens are both rejected — spec G-AUTH).
3. **Validate the fact** (`validateFact`) — bad envelope → permanent **`400`** (BEP must not re-send).
   `imsOrgId` is canonicalised (upper-case id, literal `@AdobeOrg`); `domain` and `companyName`
   are trimmed and length-capped. `domain` must be a bare public registrable host (optionally
   with an `http(s)://` scheme; no port, path, query, fragment or credentials; IP literals,
   `localhost` and single-label hosts are rejected, like the site-only onboarding path), and the
   site is always keyed as `https://<host>`. `factId`/`subject` are printable ASCII (≤ 256),
   `companyName` has no control characters or `<`/`>`, and `occurredAt` (optional) must be an
   RFC 3339 date-time.
4. **A5** — re-verify `subject` is an admin of the fact's `imsOrgId`
   (`imsClient.getImsAdminOrganizations`). Role evidence of non-admin → **`400`**; org not yet
   visible / lookup failure → **`503`** (transient; BEP re-sends and absorbs IMS creation lag).
5. **Ack + dispatch** — `202 { status: 'accepted', imsOrgId, factId }`, then a direct async
   (`InvocationType: 'Event'`) invoke of the executor at a **pinned alias**. A dispatch failure
   maps to **`503`** (never `429`/`500`) so BEP re-sends.

Status contract: `202` accept · `400` permanent bad request · `401`/`403` auth/capability ·
`503` transient (retry-safe).

## Runtime environment variables

**Intake (HTTP api-service function)**

| Var | Purpose |
|---|---|
| `ABV_EXECUTOR_FUNCTION` | Executor Lambda function name to async-invoke. |
| `ABV_INVOKE_QUALIFIER` | Pinned executor alias — **never `$LATEST`**. Missing name/qualifier → intake `503`. |
| `IMS_HOST` / `IMS_CLIENT_ID` / `IMS_CLIENT_SECRET` / `IMS_CLIENT_CODE` | api-service IMS service credential backing the A5 `getImsAdminOrganizations` lookup. |

**Executor (dedicated `abv-onboarding-executor` Lambda)**

| Var | Purpose |
|---|---|
| `BEP_ONBOARDING_COMPLETE_URL` | Base URL of BEP's completion endpoint (path `/provisioning/onboarding-complete` is appended). Must be `https:`; each request times out after 10s and redirects are not followed. |
| `ABV_CLAIM_LEASE_MS` | Durable-claim lease. **Must strictly exceed** `ABV_EXECUTOR_TIMEOUT_MS` (fail-closed guard). |
| `ABV_EXECUTOR_TIMEOUT_MS` | Executor Lambda timeout (a correctness lever vs. the lease). |
| `ABV_COMPLETION_BACKOFF_MS` | Completion-push retry backoff base (optional; default `250`). |
| `AWS_ENV` | Resolves the executor's Vault secrets path (`${AWS_ENV}/api-service`). |
| `IMS_HOST` / `IMS_CLIENT_ID` / `IMS_CLIENT_SECRET` / `IMS_CLIENT_CODE` | Existing api-service IMS service-token client mints the consumer→BEP bearer for the A4 push. In Dev, `IMS_CLIENT_ID` is `aem-project-collab-service`; confirm the deployed token has `@AdobeService` user ID and `system` scope and that BEP Dev allowlists the ID. A dedicated service-token client is post-demo hardening. |

After the intake returns `202`, BEP does not re-send the fact. Unexpected executor or
guard dependency failures mark only the **local** claim `FAILED` (reacquirable) and
throw for AWS retry; they never push BEP `FAILED` (BEP's first completion wins).
An unexpired `IN_PROGRESS` claim also throws without running onboarding. Exhausted
AWS retries go to the configured OnFailure destination. Check whether the original
holder completed, then wait for the lease to expire before re-invoking the executor
with the retained fact; a concurrent duplicate may produce an OnFailure false alarm.
Lease expiry alone does not schedule a re-drive.

Guard outcomes (`validateSiteNotOnboarded` returns a `reason`):

| Guard result | Executor outcome |
|---|---|
| valid (no site, or a site in the default/demo org without a data folder) | onboard (a default/demo-org site is moved into the trial org, as on the other onboarding paths) |
| `DEPENDENCY` (retryable) | release the local claim, throw for AWS retry |
| `CRITICAL`, or `FOLDER_EXISTS` for an ASO critical site | `FAILED` (never resumed) |
| `DIFFERENT_ORG`, or `FOLDER_EXISTS` for a site in another real org | `CONFLICT` with a generic reason |
| `FOLDER_EXISTS` for a site already in the target org | resume (idempotent get-or-create) |
| `FOLDER_EXISTS` with no site, or a default/demo-org site | `FAILED` (terminal; retries would see the same state) |

A `COMPLETED` claim short-circuits to `ONBOARDED` only while its stored artifacts still hold
(the site exists in the target org with its LLMO config, the org's LLMO entitlement is the
stored one, and the site is still enrolled; an LLMO offboard fails the last two checks). A stale
claim is invalidated (`AbvOnboardingStaleClaim` metric) and the normal path re-runs.

The BEP completion body contains only A4 fields. `warning` remains in logs and
invocation ID in the `x-invocation-id` header. Completion `429` is transient:
honor `Retry-After` when it fits the bounded push budget; otherwise fail the
invocation for retry rather than sending a completion prematurely.

## Observability (EMF, namespace `Mysticat/AbvOnboarding`)

- `AbvOnboardingRequiredWorkFailed` (`Cause`: `Brandalf`/`PromptSuggestion`/`Both`/`Unknown`) —
  onboarding pushed `ONBOARDED` but Brandalf/prompt generation was degraded; **the Phase-1
  recovery path is an ops re-trigger off this alarm** (ships with the feature).
- `AbvCompletionPushRejected` (`Status`, `Code`) — BEP rejected a completion with a
  `3xx` or non-`429` `4xx` (contract/auth/URL error; not retried).
- `AbvOnboardingStaleClaim` — a `COMPLETED` claim's artifacts no longer held; the claim was
  invalidated and onboarding re-ran.
- `AbvClaimInvalidationFailed` — the LLMO offboard could not invalidate the ABV claim
  (the offboard still succeeds; the executor's stale-claim check is the backstop).
- `AbvCompletionPushExhausted` (`Status`) — the transient (`429`/`5xx`/network)
  push budget was spent;
  the invocation fails and AWS re-enters (lease + `COMPLETED` claim keep it idempotent).

## Tests

- **Unit:** `test/controllers/event/abv-onboarding.test.js`, `test/support/abv-onboarding/*.test.js`,
  `test/abv-onboarding-executor/index.test.js`.
- **Integration (intake):** `test/it/shared/tests/abv-onboarding.js` (wired by
  `test/it/postgres/abv-onboarding.test.js`) drives `POST /event/abv-onboarding` end to end
  against the dockerized Postgres, mocking only the Lambda invoke and the A5 IMS lookup in the
  in-process dev server.

### Enabling the executor integration tests

The executor cases (b/c/d in `test/it/shared/tests/abv-onboarding.js`) are `it.skip`-ped
**pending the IT DB image bump**. The `AbvOnboardingClaim` model is available
(`@adobe/spacecat-shared-data-access` 4.36.0, spacecat-shared PR #1954), and the
`abv_onboarding_claims` table + `wrpc_acquire` / `wrpc_finalize` / `wrpc_invalidate` RPCs
shipped in mysticat-data-service v5.145.0 (PR #1106), but the pinned IT DB image predates it.

To enable: roll the pinned IT DB image to v5.145.0 or later (or, for local iteration, apply
the table/RPCs via `seed-data/abv-onboarding-claims.js` `seedAbvOnboardingClaimsSchema()`,
**after reconciling that contract-derived DDL with PR #1106**); then un-skip the cases and
assert Org/Site/Entitlement/`SiteEnrollment` creation, the
`ONBOARDED`/`COMPLETED`/`CONFLICT` outcomes, and redelivery idempotency.
