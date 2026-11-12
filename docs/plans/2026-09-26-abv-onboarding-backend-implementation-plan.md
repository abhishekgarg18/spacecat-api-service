# ABV Onboarding Backend - Implementation Plan (Phase-1, happy path)

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make ABV FREE_TRIAL onboarding runnable server-to-server from a BEP provisioning fact - a dedicated fact-intake route that authenticates the S2S consumer, verifies the fact (schema + A5 admin check), acks `202`, then runs today's Brandalf onboarding **off the request path in a background invocation of the api-service function itself (async self-invoke, no queue, no separate Lambda)** and pushes a completion signal back to BEP.

> **Amended 2026-11-12 (SITES-52547):** the self-invoke payload is `{ type: 'abv-onboarding-run', fact }`, not `{ type: 'abv-onboarding-run', body }` as first planned. helix-universal's Lambda adapter reads a top-level `body` as an HTTP request body, so the original shape never started a run (fixed in #417, 2026-11-10). The steps below are updated to the shipped key.

**Architecture:** One HTTP route plus a background run in the **same** `spacecat-api-service` Lambda, no queue, no separate function (updated 2026-09-30, see the decision callout below):
1. **Fact-intake** `POST /event/abv-onboarding` (route name proposed - confirm) - an **S2S route** authenticated by the existing `s2sAuthWrapper` via a capability entry in `routeRequiredCapabilities` (BEP is registered as an S2S consumer holding that capability), **plus a controller-side Layer-2 `hasS2SCapability` check that is the only gate** (no admin path - the route rejects every non-S2S caller, admins included, per the spec's G-AUTH). The controller validates the fact schema, runs the **synchronous A5 admin check** (`getImsAdminOrganizations`), returns `202`, and **async self-invokes the running api-service function** (`InvocationType: 'Event'`, unqualified) with `{ type: 'abv-onboarding-run', fact }`.
2. **Background run** - `abvSelfInvokeRouter` (`src/support/abv-onboarding/self-invoke.js`), placed in `src/index.js` **before the auth wrappers** (and after dataAccess/sqs/s3/ims/vault), handles only non-HTTP events with that `type` (API Gateway always sets `requestContext`, so no internet request reaches it). It re-validates the body with `validateFact` and calls `runOnboarding` (`src/support/abv-onboarding/executor.js`), which acquires a **durable per-`(org,domain)` claim** on **Aurora Postgres** (Task 1b - idempotency marker + concurrency lease), reuses the caller-side guard `validateSiteNotOnboarded`, runs the existing `performLlmoOnboarding` **in-process**, reads `entitlementId` via `TierClient`, best-effort triggers the brand-profile agent, emits a warning + EMF metric if `requiredWorkFailed` (no inline re-submit), finalizes the claim, and `POST`s a **definitive** completion to BEP's `/provisioning/onboarding-complete`. A transient/unknown error releases the local claim and throws, so AWS retries the async invoke, without sending BEP `FAILED`. ("Executor" below means `runOnboarding` running in that background invocation.)

Rationale: Dominique's 2026-09-27 decision was to **async-invoke off the request path** (not inline - a synchronous run overruns Fastly's ~15s first-byte and BEP's 5s read timeout; and "ack and keep going" is impossible because a Lambda freezes once the handler returns), with **no queue, no reaper, no transactional outbox, no DLQ**. His stated first choice was to self-invoke the *same* api-service function. This plan first took his pre-authorized fallback (a dedicated executor Lambda); on 2026-09-30 it moved to his first choice, the self-invoke (see the callout below). **Before the intake returns `202`**, BEP re-sends a fact after a `5xx`; **after `202`**, BEP does not re-send it. Recovery then depends on AWS async-invoke retries (2) and an OnFailure operator re-drive after lease expiry; BEP's completion deadline detects a failure but does not re-run onboarding. ABV **agrees to BEP data-model R9**: after BEP enables it, a valid late `ONBOARDED` will recover the subscription from `ONBOARD_UNCONFIRMED` to `ONBOARDED` (until then BEP accepts the delivery but leaves the subscription unconfirmed). R9 is not a Tuesday blocker.

> **Decision update (2026-09-30): self-invoke of the same function, not a dedicated executor Lambda.** The 2026-09-27 version of this plan rejected the self-invoke because a bare async invoke carries no `Authorization`, so the auth chain would `401` it (and a returned `401` counts as a *successful* invocation, so AWS never retries). That holds only if the event goes through the auth wrappers. `abvSelfInvokeRouter` handles the non-HTTP event **before** them, after dataAccess/sqs/s3/ims/vault, so it gets a real assembled context; helix-universal passes non-HTTP events to the handler and rethrows their errors, so AWS's 2 async retries fire. The api-service Lambda already has the 15-minute timeout and the Vault config the run needs. Its role (`spacecat-role-lambda-generic`, `spacecat-policy-lambda-invoke`) may invoke only the **unqualified** function ARN (IAM policy simulator, dev/stage/prod, 2026-09-30), so the self-invoke is unqualified (`$LATEST`): identical to the `latest` alias in stage/prod, but in dev branch deploys also update `$LATEST`. This removes the separate function, its CI deploy step and its IAM grant. Implemented in spacecat-api-service#60; the dedicated executor bundle (`src/abv-onboarding-executor/`) is removed. **OnFailure status: launch gate, not yet configured** - an async-invoke `OnFailure` destination (plus max event age and an alarm) on the api-service function is required before real prod traffic, not for the dev E2E run. Every OnFailure reference below describes that gated state. Until it exists, a fact that exhausts AWS's retries after the `202` is lost on our side: BEP does not re-send after `202`, and a re-send by `factId` is not part of BEP's Phase-1 happy path. Recovery is then a manual operator re-invoke with the fact reconstructed out of band, which is why OnFailure is a launch gate. The only supported caller of the self-invoke event is the intake's `dispatchOnboarding`.

**Tech Stack:** Node 24.x, ESM (JS, `// @ts-check`-gated type-checking); `spacecat-api-service` (mocha/chai/sinon/esmock/nock, `c8`, `hedy`/helix-deploy); `@adobe/spacecat-shared-tier-client`; `@adobe/spacecat-shared-data-access` v3 (PostgREST → Aurora Postgres); `mysticat-data-service` (claim table DDL + acquire/finalize/invalidate RPCs); AWS SDK v3 Lambda client (`@aws-sdk/client-lambda`); Adobe IMS S2S via the existing `s2sAuthWrapper` + consumer capability registry (no new auth handler); IMS admin lookup via `getImsAdminOrganizations` (`@adobe/spacecat-shared-ims-client` >= 1.11.8, api-service pins 1.16.0).

**Spec (read both - the plan argues from them):**
- `mysticat-architecture` `products/abv/abv-onboarding-provisioning.md` (the backend contract; auth + async-execution + A5 revised 2026-09-27). **On PR #8** (branch `docs/abv-onboarding-auth-s2s-proposal`), pending merge to `main` - use the PR until it merges (a `/blob/main/` link 404s today): https://github.com/Adobe-AEM-Sites/mysticat-architecture/pull/8/files
- `Adobe-AEM-Sites/brand-experience-provisioner` `docs/bep-provisioning-fact-contract.md` (A1-A5, completion enum, Part B artifacts)

## Environment matrix (required before the BEP Dev run)

| Hop | Dev (BEP Dev ↔ SpaceCat dev) | Prod (BEP prod ↔ SpaceCat prod) | Credential / verification |
|---|---|---|---|
| BEP creates the IMS Org and subject-admin binding | IMS stage (`ims-na1-stg1.adobelogin.com`) | IMS prod (`ims-na1.adobelogin.com`) | BEP org-provisioning credential; BEP owns the stage/prod binding. |
| BEP mints a SpaceCat S2S session | `POST https://llmo.experiencecloud.page/api/ci/auth/s2s/login` → IMS stage | `POST https://llmo.experiencecloud.live/api/v1/auth/s2s/login` → IMS prod | BEP fact-emitter TA in ASO UAT2 (IMS stage) / Sites Internal (IMS prod), registered with `organization:create` and an LLMO entitlement. Confirm the deployed login resolves against the matching IMS environment. |
| BEP sends the fact | `POST https://llmo.experiencecloud.page/api/ci/event/abv-onboarding` | `POST https://llmo.experiencecloud.live/api/v1/event/abv-onboarding` | SpaceCat S2S session from the preceding row; Fastly derives `x-product=LLMO` from Host, not from a client header. |
| SpaceCat verifies A5 | SpaceCat dev `/api/ci` → IMS stage `/ims/admin_organizations/v4` | SpaceCat prod `/api/v1` → IMS prod `/ims/admin_organizations/v4` | api-service's IMS **service** credential (`IMS_HOST` / `IMS_CLIENT_ID` / `IMS_CLIENT_SECRET` / `IMS_CLIENT_CODE`), not BEP's TA. Check the deployed `IMS_HOST` and permission to query the subject's stage/prod admin-orgs; the intended mapping is documented, not yet verified in the deployed environment. |
| ABV pushes completion to BEP | SpaceCat dev executor → `POST https://bep-dev.adobe.io/provisioning/onboarding-complete` (BEP Dev reachable) | SpaceCat prod executor → BEP prod `/provisioning/onboarding-complete` (host to confirm) | For Tuesday, use api-service's existing IMS **service-token** client in **IMS stage** via `imsClient.getServiceAccessToken()` (`authorization_code`/client code), as #36 does. SpaceCat dev's `dx_mysticat/dev/api-service` Vault `IMS_CLIENT_ID` is **`aem-project-collab-service`** (read 2026-09-28; shared with Dominique for BEP Dev's allowlist); this is not published in BEP's repo. BEP accepts a `user_id` ending `@AdobeService` with the `system` scope; an OAuth Server-to-Server technical-account token (`@techacct.adobe.com`) gets `401`. **Still verify** the executor's actual IMS-stage token type, scope and wiring without sharing the token. A dedicated **service-token** client is post-demo hardening. |

The LLMO host and IMS token endpoints follow `docs/s2s/CONSUMER_INTEGRATION_GUIDE.md` (Environment URLs). **Gate the Dev run** on checking all three deployed credential paths (BEP login, api-service A5, executor completion push) against IMS stage; a mixed environment makes A5 return `503` or BEP reject completion with `401`. BEP's Dev journey temporarily allowlists its **own** provisioner-stage client as an ABV stand-in for the fake run (`brand-experience-provisioner/scripts/dev_journey.py`); that ID is **not** the ABV api-service client ID.

## Phase-1 simplifications (deltas from the spec - intentional, per 2026-09-27 decisions)

The spec is the design of record; this plan implements a deliberately lean subset. Each delta is a documented choice, not a silent gap:

1. **No SQS - an async self-invoke of the api-service function.** Onboarding runs off the request path in a background invocation of the same function (`InvocationType: 'Event'`), not a queue+worker and not a separate executor Lambda (see the decision callout). The api-service Lambda already carries the 15-minute timeout the run needs.
2. **No reaper, no transactional outbox, no DLQ (per Dominique 2026-09-27).** Idempotency + concurrency ride on a durable per-`(org,domain)` claim/lease on **Aurora Postgres** (Task 1b + Task 3). The claim's `COMPLETED` status is written **last** (only after a successful run + artifacts); a compare-and-set `acquire` serializes concurrent facts; a lease expiry permits a later re-entry to reclaim a crashed holder. Before `202`, BEP's outbox retries `5xx`; **after `202`, it never re-sends the fact**. AWS's two async retries must therefore remain effective for post-ack failures; BEP's deadline detects an unresolved run, not a retry. A caught transient fault releases the claim for retry without pushing BEP `FAILED`; a hard crash cannot release it. When a retry encounters a live `IN_PROGRESS` claim, it throws rather than reporting success, so exhausted retries reach the OnFailure destination for post-lease operator re-drive (Open items). A rare concurrent duplicate may produce an OnFailure notification despite a successful holder; the operator checks the claim before re-driving.
3. **`ONBOARDED` gates on the landing artifacts** (entitlement + enabled site), **not** on DRS/Brandalf prompt generation. This matches the code: `createEntitlementAndEnrollment` runs unconditionally and *throws* on failure (aborting onboarding), while the Brandalf/DRS submission is **best-effort by design** (`activateBrandAndGeneratePrompts` never throws). So a successful `performLlmoOnboarding` return == artifacts landed. On `result.brandActivation.requiredWorkFailed` (DRS degraded / prompts pending) the executor pushes `ONBOARDED` **with a warning** (a `log.warn` - the definite Phase-1 signal) + an EMF metric - never a `FAILED` push for a degraded DRS. It does **not** hand-roll an inline Brandalf re-submit - a **decided Phase-1 delta from spec §5.1**: since `ONBOARDED` already does not gate on DRS/prompt generation, a degraded submit is accepted as a Phase-1 gap, surfaced by the EMF alarm and recovered by an **ops re-trigger off the alarm** (the prompt-suggestion reconciler at `llmo-onboarding.js:52` is **planned/not-yet-built** and **PAID-only** - line 1649 - so it does **not** cover FREE_TRIAL ABV); a blind inline re-submit is out of scope (the broad `requiredWorkFailed` gate + the real `DrsClient.createFrom(context)` signature make it risky). See Open items.
4. Collision handling is the **domain-owned-by-another-org** case only (Phase-1-reachable per the ABV spec); no `PAID`-collision guard.
5. **A5 (subject is an admin of `imsOrgId`) is BUILT, re-verified synchronously at intake - not trusted from the fact** (per Dominique 2026-09-27; this reverses the earlier "trust the fact" simplification, which rested on a false premise that no by-user-id service lookup exists). The intake calls **`getImsAdminOrganizations(subject)`** on api-service's own IMS **service** token (`@adobe/spacecat-shared-ims-client` 1.16.0; auth-service already calls it) and requires `fact.imsOrgId` to appear in the returned org list (BEP just created that org and set `subject` as its admin); **if the response carries a per-org role, additionally require `ORG_ADMIN`** (defense in depth, pending schema confirmation). **Absence of `imsOrgId` from the returned list fails closed with `503`, not `400`** (the backend can't tell IMS creation-lag from a wrong pairing; BEP retries absorb the lag, a permanently-wrong pairing ends at BEP's `CEILING` dead-letter). A synchronous **`400` requires a role field explicitly showing the subject is not `ORG_ADMIN`**.

## Global Constraints (apply to every task)

- **Node 24.x** - `spacecat-api-service` `.nvmrc` = `24.15.0`; `spacecat-shared` = `24.16.0`. ESM (JS). A **`type-check` gate now runs in pre-commit AND CI** (`npm run type-check`); it must pass (requires deps installed - `tsc`).
- **Intake route wiring** - add `POST /event/abv-onboarding` to `src/routes/index.js` (route→handler map **and** the `getRouteHandlers` parameter list) and instantiate `AbvOnboardingController()` in `src/index.js`, passing it into `getRouteHandlers(...)` (wire it beside `fulfillmentController` at `src/index.js:252,324`).
- **Intake auth = `s2sAuthWrapper` + capability `organization:create` + a controller Layer-2 `hasS2SCapability` check that is the ONLY gate (no admin bypass).** Add the route to `routeRequiredCapabilities` in `src/routes/required-capabilities.js` with **`CAP_ORGANIZATION_CREATE`** (`organization:create`). This is **schema-valid today** - `Consumer.CAPABILITIES` already includes `create` and `Organization` is a registered entity in `@adobe/spacecat-shared-data-access` `entity.registry.js`, so **no new entity and no spacecat-shared release** is needed for the capability. Reserve the constant for the ABV fact intake in `src/routes/capability-constants.js`; nothing else uses it (`POST /organizations` requires `organization:write`). Because it is capability-mapped (S2S-only, not a FACS customer surface), also add it to `INTERNAL_ROUTES` in `src/routes/facs-capabilities.js` so the union-equality test passes. **The controller MUST do the Layer-2 check with `hasS2SCapability(CAP_ORGANIZATION_CREATE)` and NO admin bypass** - the spec's G-AUTH requires this route reject user *and* admin tokens (capability-only, unlike `createSite`). Both the route map and the controller must reference the **same** constant (the `capability-constants drift coverage` test enforces this).
- **Do NOT add a new auth handler.** SITES-34224 freezes new bespoke auth surfaces (the global raw-IMS `AdobeImsHandler` was removed and must not be reintroduced; `RouteScopedLegacyApiKeyHandler`'s list is frozen). The controller reads the authenticated consumer identity from `context.attributes.authInfo`; it does not parse a raw token. `imsOrgId` comes from the fact body, not from the consumer identity.
- **`x-product` = `LLMO`, host-set.** BEP calls the LLMO host (`llmo.experiencecloud.live` prod / `llmo.experiencecloud.page` dev) for both `/auth/s2s/login` and the intake POST; the Fastly edge overwrites `x-product` from the request host. So the internal fact-emitter org must hold an **LLMO** entitlement (a one-time provisioning step, tracked in Open items). The controller does not read/trust a client-supplied `x-product`.
- **The background run is an async self-invoke, not a route and not a separate Lambda.** `dispatchOnboarding` invokes `env.AWS_LAMBDA_FUNCTION_NAME` (set by the Lambda runtime) **unqualified** with `InvocationType: 'Event'` and `{ type: 'abv-onboarding-run', fact }` (never `body`: the adapter reads it as an HTTP body, #417); a missing name (e.g. local dev) throws, so the intake returns `503`. `abvSelfInvokeRouter` is wired in `src/index.js` right around `wrappedMain` (outside `s2sAuthWrapper`/`authWrapper`/`readOnlyAdminWrapper`/`facsWrapper`, inside dataAccess/sqs/s3/ims/vault), matches only non-HTTP events with that `type`, re-runs `validateFact`, and calls `runOnboarding`. It has **no** entry in `routes/index.js`, `required-capabilities.js`, or `facs-capabilities.js`. No IAM change: the role can already invoke the unqualified function; pinning an alias would need `function:spacecat-services--api-service:*` in `spacecat-policy-lambda-invoke` (spacecat-infrastructure).
- **Never write DB rows directly** - go through `dataAccess` models / `TierClient`. **Never** `readFileSync(import.meta.url)` or sibling-file reads at module load (Lambda bundle constraint); inline static data as JS-module `export const`.
- **New endpoint => OpenAPI** entry in `docs/openapi/` + `npm run docs:lint` passes.
- **Coverage gate (`.nycrc.json`):** `check-coverage: true`, **lines/branches/statements >= 90%**, `all: true` over `src/**`. New `src/` code must be covered.
- **`imsOrgId`** is taken from the fact, never end-user input; format `^[a-z0-9]{24}@AdobeOrg$` (case-insensitive - **compare it case-insensitively everywhere**, incl. the A5 org match).
- **Never answer `429`.** BEP dead-letters every `4xx` except `401`/`403`. A transient/overload/dispatch failure is `503` (BEP re-sends the fact); a bad request is `400`; an auth failure is `401`/`403`.

## Review Focus (inputs the happy path won't exercise but a real caller will hit)

Each line names an input/condition + expected behavior, and is pinned to a task's tests:

1. **Redelivered fact for a `COMPLETED` claim** → the executor short-circuits on the claim (no guard call, no re-run) and pushes idempotent `ONBOARDED` from the claim's stored artifacts. **Concurrent duplicate facts / AWS retry against a live `IN_PROGRESS` claim** → the claim's compare-and-set `acquire` serializes them; the non-holder **throws** without onboarding or pushing a completion so exhausted retries reach OnFailure (an operator must distinguish concurrent success from a crash). *(Task 1b + Task 3 tests.)*
2. **Domain already onboarded under a different org** → the executor pushes `CONFLICT`, never `ONBOARDED`, and makes **no** call into `performLlmoOnboarding`. *(Task 3 test.)*
3. **A prior run crashed (claim `IN_PROGRESS`, lease expired) after it created the SharePoint folder / site under the target org** → AWS retries against the live lease throw until OnFailure records the fact. After the lease expires, an operator re-invokes the executor with that fact; `acquire` reclaims it and resumes via idempotent `performLlmoOnboarding` (get-or-create). A BEP fact re-send is **not** available after `202`. Verify the OnFailure destination actually receives the fact and the post-lease re-drive succeeds. `COMPLETED` is written only after success, so a crash never yields a false `ONBOARDED`. *(Task 1b + Task 3 tests; Open items.)*
4. **A5 fails** - `imsOrgId` **absent** from the subject's admin-org list → `503`, no dispatch (BEP re-sends; a permanently-wrong pairing ends at BEP's `CEILING` dead-letter). A role field showing the subject is **not `ORG_ADMIN`** → `400`, no dispatch. *(Task 2 test.)*
5. **Caller is authenticated but lacks the capability** (incl. an admin user token) → the controller Layer-2 check returns `403`, no side effect. **No token / bad S2S token** → `s2sAuthWrapper` returns `401`/`403`. *(Task 2 test.)*
6. **Malformed fact** (missing `imsOrgId`/`domain`/`subject`/`factId`/`companyName`, bad `imsOrgId` shape, unsupported `specVersion`/`type`) → `400`, no dispatch. *(Task 2 test.)*
7. **Executor's `performLlmoOnboarding` throws or the guard cannot validate** → no BEP completion; mark only the **local claim** retryable and rethrow so AWS can retry. BEP's first completion wins: once it records `FAILED`, a later `ONBOARDED` gets `409`; `FAILED` is only for a proven definitive failure. A `requiredWorkFailed` result (DRS degraded) still pushes `ONBOARDED` (with a warning + metric; no inline re-submit). An exhausted-`5xx` completion push or a post-success read failure throws; an unresolved lease may still block a retry (Open items). *(Task 3 + Task 4 tests.)*
8. **Offboard after onboarding** → the offboard flow invalidates the `(org,domain)` claim, so a later fact for the same org is not falsely short-circuited to `ONBOARDED` (re-onboard-after-offboard itself is out of Phase-1 scope). *(Task 1b + Task 6 tests.)*

---

## Verification gates

### spacecat-api-service
- **Package manager:** npm. **Node:** 24.15.0 (`.nvmrc`).
- **Unit tests:** `npm test` (`c8 --skip-full mocha ... --ignore=test/it/**`). Filter during dev: `npx mocha test/controllers/event/abv-onboarding.test.js`.
- **Integration tests (required for the new endpoint):** `npx mocha --require test/it/postgres/harness.js --timeout 30000 'test/it/postgres/**/*.test.js'` (Docker + ECR). Add seed IDs, seed data, shared factory, and a wiring file per `test/it/README.md`.
- **Lint:** `npm run lint`. **Type-check (pre-commit + CI gate):** `npm run type-check` - requires deps installed (`tsc`). **OpenAPI:** `npm run docs:lint` then `npm run docs:build`.
- **Bundle:** `npm run build` - must build and load cleanly (validates the Lambda bundle; required since we add a top-level route, a pre-auth router, and an AWS SDK Lambda client).
- **Coverage thresholds:** lines/branches/statements >= 90% (`.nycrc.json`).
- **Pre-commit hooks:** husky runs `lint-staged` + `docs:lint` + `type-check` on **every** commit, so **deps must be installed** (`npm ci`). `--no-verify` is prohibited (workspace rule).

### spacecat-shared (tier-client + data-access) and mysticat-data-service
- **spacecat-shared:** npm workspaces, Node 24.16.0. **Test (scoped):** `npm test -w @adobe/spacecat-shared-tier-client` (Task 1) and `npm test -w @adobe/spacecat-shared-data-access` (Task 1b model). **Lint:** `npm run lint -w <pkg>`. **Coverage:** match each package's existing `c8` gate.
- **mysticat-data-service (Task 1b DDL + RPCs):** Python (Poetry, `uv`/`pytest`, Ruff). **Test:** `uv run pytest` (claim table migration + `acquire`/`finalize`/`invalidate` RPC tests). **Lint/format:** `ruff check` + `ruff format`. Match the repo's `pytest-cov` gate.

---

## Task 1: `createEntitlement` accepts a caller-supplied quota (spacecat-shared)

**Repo:** `spacecat-shared` / `packages/spacecat-shared-tier-client`

**Files:**
- Modify: `src/tier-client.js` (`createEntitlement`) - currently hardcodes `quotas.llmo_trial_prompts` (~`:178`)
- Test: `test/tier-client.test.js`

**Interfaces:**
- Produces: `createEntitlement(tier, { quotas } = {})` - when `quotas` is supplied, it is used verbatim; when omitted, the current hardcoded default is preserved (backward-compatible for the 3 existing callers). Return shape unchanged (`{ entitlement, siteEnrollment }`).

- [ ] **Step 1: Write the failing test** - add to `test/tier-client.test.js`:

```js
it('uses caller-supplied quotas when provided', async () => {
  const tc = await TierClient.createForSite(context, site, 'LLMO');
  await tc.createEntitlement('FREE_TRIAL', { quotas: { llmo_trial_prompts: 500 } });
  expect(mockEntitlement.create).to.have.been.calledWithMatch({ quotas: { llmo_trial_prompts: 500 } });
});
it('falls back to the default quota when none supplied', async () => {
  const tc = await TierClient.createForSite(context, site, 'LLMO');
  await tc.createEntitlement('FREE_TRIAL');
  expect(mockEntitlement.create).to.have.been.calledWithMatch({ quotas: { llmo_trial_prompts: 200 } });
});
```

- [ ] **Step 2: Run to verify it fails** - `npm test -w @adobe/spacecat-shared-tier-client` → first test FAILS.
- [ ] **Step 3: Implement** - change `createEntitlement(tier)` to `createEntitlement(tier, opts = {})`; `const quotas = opts.quotas ?? DEFAULT_QUOTAS[productCode]`; pass `quotas` into the entitlement create. Do not change the first positional arg or the return shape.
- [ ] **Step 4: Run to verify pass** - both pass; coverage holds.
- [ ] **Step 5: Lint + commit** - `npm run lint -w @adobe/spacecat-shared-tier-client`; `git commit -m "feat(tier-client): allow caller-supplied entitlement quotas"`.

> **Cross-repo note:** api-service consumes this via its `@adobe/spacecat-shared-tier-client` dependency. Until a release is cut, api-service can proceed against the current default (200); the param is not on the critical path for the happy flow (Open items).

---

## Task 1b: `AbvOnboardingClaim` durable claim on Aurora Postgres (mysticat-data-service + data-access)

**Repos:** `mysticat-data-service` (DDL + RPCs) and `spacecat-shared` / `packages/spacecat-shared-data-access` (v3 model surfacing it on `context.dataAccess`)

A durable per-`(org,domain)` claim/lease on **Aurora Postgres** (spec §5.2/§6.2) - the executor's idempotency marker + concurrency lock (Task 3). One row per onboarding target, keyed on `imsOrgId` + normalized `baseURL`. **Postgres, not DynamoDB** - the atomic compare-and-set is expressed as a Postgres function (RPC), since PostgREST cannot express the "no row OR terminal-failure OR expired-`IN_PROGRESS`-lease" condition atomically in a single REST call.

**Files:**
- Create (mysticat-data-service): a migration for `abv_onboarding_claims` + three `SECURITY DEFINER` RPCs (`rpc_acquire_abv_claim`, `rpc_finalize_abv_claim`, `rpc_invalidate_abv_claim`). Grant EXECUTE to the service role only (**not** `postgrest_anon` - see the anon-write-surface lesson, SITES-48462).
- Create (spacecat-shared-data-access): the `AbvOnboardingClaim` model wrapping those RPCs; register it so it surfaces on `context.dataAccess`.
- Test: mysticat-data-service `pytest` (migration + RPC concurrency); data-access model tests.

**Schema:** `{ ims_org_id, base_url, status: 'IN_PROGRESS'|'COMPLETED'|'FAILED'|'CONFLICT', fact_id, holder (per-attempt token, e.g. a uuid), lease_expires_at (timestamptz), artifacts jsonb NULL ({ siteId, entitlementId }), reason text NULL, created_at, updated_at }`. **Primary key = `(ims_org_id, base_url)`.**

**Interfaces (produce):**
- `acquire({ imsOrgId, baseURL, factId, leaseMs, holder }) -> { acquired: boolean, claim }` - one **atomic** RPC (`INSERT ... ON CONFLICT (ims_org_id, base_url) DO UPDATE SET status='IN_PROGRESS', holder=$holder, fact_id=$factId, lease_expires_at=now()+$leaseMs ... WHERE existing.status IN ('FAILED','CONFLICT') OR (existing.status = 'IN_PROGRESS' AND existing.lease_expires_at < now())`, `RETURNING *` + a computed `acquired`). Creates or reclaims the claim as `IN_PROGRESS` with a fresh `holder` token and `lease_expires_at = now() + leaseMs`, succeeding iff there is **no** claim OR it is `FAILED`/`CONFLICT` OR it is an **`IN_PROGRESS`** claim whose lease expired. **A `COMPLETED` claim is NEVER re-acquired** - there is no lease-expiry path for it (it is the permanent success marker); its `lease_expires_at` is irrelevant. Returns `{ acquired: true, claim }` (the `claim` carries the new `holder`) on success; `{ acquired: false, claim }` when a live claim blocks (`COMPLETED`, or an unexpired `IN_PROGRESS`).
- `finalize(claim, { status, artifacts?, reason? }) -> Promise` - RPC that sets the terminal `status` (+ `artifacts` for `COMPLETED`), **conditional on still holding the lease and being the current holder** (`WHERE ims_org_id=$imsOrgId AND base_url=$baseURL AND holder=$claim.holder AND lease_expires_at > now()`). The **`holder` token distinguishes attempts** - `fact_id` alone cannot, because an AWS async-retry of the same invocation carries the same `factId`, so a slow original holder and its reclaimer would be indistinguishable by `factId`. `COMPLETED` is the written-last completion marker.
- `invalidate({ imsOrgId, baseURL }) -> Promise` - RPC that deletes the claim (any status); **called by the offboard flow** (Task 6) so a later re-onboard is not falsely short-circuited.

- [ ] **Step 1 (mysticat-data-service): Write failing tests** - concurrent double-`acquire` (only one gets `acquired:true`); `acquire` → `{acquired:false, COMPLETED}` for a finished claim **even after its lease timestamp has passed** (COMPLETED is never reclaimed); `acquire` reclaims an expired-lease `IN_PROGRESS`; `finalize` persists `COMPLETED`+artifacts and **no-ops when the `holder` no longer matches** (a reclaimer took over); a `FAILED` claim is re-acquirable; `invalidate` removes the claim so the next `acquire` is a fresh create. Assert EXECUTE is **not** granted to `postgrest_anon`.
- [ ] **Step 2-4: Implement the migration + RPCs; run `uv run pytest`; `ruff check`/`ruff format`.** Commit: `git commit -m "feat(data): abv_onboarding_claims table + acquire/finalize/invalidate RPCs"`.
- [ ] **Step 5 (spacecat-shared-data-access): model + tests** wrapping the three RPCs on `context.dataAccess.AbvOnboardingClaim` (the model mints the `holder` token on `acquire`); run `npm test -w @adobe/spacecat-shared-data-access`. Commit: `git commit -m "feat(data-access): AbvOnboardingClaim model over abv_onboarding_claims RPCs"`.

> **Cross-repo note:** consumed by api-service via `@adobe/spacecat-shared-data-access`; a release must be cut (+ the api-service dep bumped) and the mysticat-data-service migration applied before Task 3's executor can use it. No direct row writes - all operations go through the RPCs.

---

## Task 2: Fact-intake route - S2S auth + Layer-2 (capability-only) + A5 + validate + `202` + async dispatch

**Repo:** `spacecat-api-service`

**Files:**
- Create: `src/controllers/event/abv-onboarding.js` (`AbvOnboardingController` with `intake`)
- Create: `src/support/abv-onboarding/fact.js` (fact schema validation + `baseURL` composition). Reuse the real helper `composeBaseURL(domain)` from **`@adobe/spacecat-shared-utils`** (where `llmo.js` itself imports it - it is **not** exported by `llmo.js`) - do NOT invent a `normalizeBaseURL`.
- Create: `src/support/abv-onboarding/a5.js` (`verifyA5(subject, imsOrgId, context)` - the `getImsAdminOrganizations` admin check)
- Create: `src/support/abv-onboarding/dispatch.js` (`dispatchOnboarding` - the async self-invoke of the api-service function; shared with Task 3)
- Modify: `src/routes/index.js` - add `'POST /event/abv-onboarding': abvOnboardingController.intake,` (map + `getRouteHandlers` params)
- Modify: `src/index.js` - instantiate `AbvOnboardingController()`, pass it into `getRouteHandlers(...)`
- Modify: `src/routes/required-capabilities.js` - add `'POST /event/abv-onboarding': CAP_ORGANIZATION_CREATE` (import from `capability-constants.js`)
- Modify: `src/routes/capability-constants.js` - add/reserve `CAP_ORGANIZATION_CREATE = 'organization:create'`
- Modify: `src/routes/facs-capabilities.js` - add `'POST /event/abv-onboarding'` to `INTERNAL_ROUTES`
- Test: `test/controllers/event/abv-onboarding.test.js`, `test/support/abv-onboarding/fact.test.js`, `test/support/abv-onboarding/a5.test.js`; route-match + capability-drift assertions
- Docs: `docs/openapi/` path entry for `POST /event/abv-onboarding`

**Interfaces:**
- Consumes: the BEP fact envelope `{ specVersion, type, factId, occurredAt, imsOrgId, subject, domain, companyName }` (contract A1); the authenticated identity from `context.attributes.authInfo` (via `AccessControlUtil`); `context.imsClient.getImsAdminOrganizations`.
- Produces: `intake(context) -> Response` - `403` when the caller lacks the capability (`401`/`403` for no/bad token from `s2sAuthWrapper`); `400` malformed or A5 role-shows-non-admin; `503` when A5 is absent-from-list (lag/wrong-pairing) or the dispatch fails; `202` on accept (calls `dispatchOnboarding(fact, context)` then returns without awaiting the run). **Never `429`/`500` on the transient path.**
- Produces: `validateFact(body) -> { ok: true, fact } | { ok: false, code, message }`; `verifyA5(subject, imsOrgId, context) -> { ok: true } | { ok: false, code, message }` (`code` 503 = `imsOrgId` absent from the admin-org list (lag or wrong pairing) or IMS error; 400 = a role field shows the subject is not `ORG_ADMIN`).

- [ ] **Step 1: Write failing fact-validation tests** - `test/support/abv-onboarding/fact.test.js` (happy case + one rejection per required field, each isolating that branch):

```js
const GOOD = { specVersion: '1.0', type: 'com.adobe.bep.org-provisioned', factId: 'f-1',
  occurredAt: '2026-09-26T00:00:00Z', imsOrgId: 'A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg',
  subject: 'x@AdobeID', domain: 'example.com', companyName: 'Example' };
it('accepts a well-formed fact', () => {
  const r = validateFact(GOOD);
  expect(r.ok).to.be.true; expect(r.fact.baseURL).to.equal('https://example.com'); expect(r.fact.brandName).to.equal('Example');
});
it('rejects an unsupported type', () => { expect(validateFact({ ...GOOD, type: 'x' }).code).to.equal(400); });
it('rejects a missing specVersion', () => { const { specVersion, ...b } = GOOD; expect(validateFact(b).message).to.match(/specVersion/); });
it('rejects an unsupported specVersion', () => { expect(validateFact({ ...GOOD, specVersion: '99.0' }).message).to.match(/specVersion/); });
it('rejects a missing factId', () => { const { factId, ...b } = GOOD; expect(validateFact(b).message).to.match(/factId/); });
it('rejects a bad imsOrgId shape', () => { expect(validateFact({ ...GOOD, imsOrgId: 'nope' }).message).to.match(/imsOrgId/); });
it('rejects a missing subject', () => { const { subject, ...b } = GOOD; expect(validateFact(b).message).to.match(/subject/); });
it('rejects a missing domain', () => { const { domain, ...b } = GOOD; expect(validateFact(b).message).to.match(/domain/); });
it('rejects a missing companyName', () => { const { companyName, ...b } = GOOD; expect(validateFact(b).message).to.match(/companyName/); });
```

- [ ] **Step 2: Run → fail.** `npx mocha test/support/abv-onboarding/fact.test.js`.
- [ ] **Step 3: Implement `validateFact`** in `src/support/abv-onboarding/fact.js`:

```js
import { composeBaseURL, hasText } from '@adobe/spacecat-shared-utils'; // composeBaseURL lives here, NOT in llmo.js
const TYPE = 'com.adobe.bep.org-provisioned';
const SUPPORTED_SPEC_VERSIONS = new Set(['1.0']);
const IMS_ORG = /^[a-z0-9]{24}@AdobeOrg$/i;
export function validateFact(b = {}) {
  if (b.type !== TYPE) return { ok: false, code: 400, message: 'unsupported type' };
  if (!SUPPORTED_SPEC_VERSIONS.has(b.specVersion)) return { ok: false, code: 400, message: 'unsupported specVersion' };
  if (!hasText(b.factId)) return { ok: false, code: 400, message: 'missing factId' };
  if (!b.imsOrgId || !IMS_ORG.test(b.imsOrgId)) return { ok: false, code: 400, message: 'bad imsOrgId' };
  if (!hasText(b.subject)) return { ok: false, code: 400, message: 'missing subject' };
  if (!hasText(b.domain)) return { ok: false, code: 400, message: 'missing domain' };
  if (!hasText(b.companyName)) return { ok: false, code: 400, message: 'missing companyName' };
  const baseURL = composeBaseURL(b.domain);
  return { ok: true, fact: { specVersion: b.specVersion, type: b.type, factId: b.factId,
    occurredAt: b.occurredAt, imsOrgId: b.imsOrgId, subject: b.subject, domain: b.domain,
    baseURL, brandName: b.companyName } };
}
```

- [ ] **Step 4: Write failing A5 tests** - `test/support/abv-onboarding/a5.test.js` (stub `context.imsClient.getImsAdminOrganizations`):

```js
it('passes when imsOrgId is in the subject admin-org list (case-insensitive)', async () => {
  ims.getImsAdminOrganizations.resolves([{ orgRef: 'a1b2c3d4e5f6a7b8c9d0e1f2@adobeorg' }]);
  expect((await verifyA5('x@AdobeID', 'A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg', ctx)).ok).to.be.true;
});
it('503 when imsOrgId is absent from the admin-org list (lag or wrong pairing)', async () => {
  ims.getImsAdminOrganizations.resolves([{ orgRef: 'OTHER000000000000000000@AdobeOrg' }]);
  const r = await verifyA5('x@AdobeID', 'A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg', ctx);
  expect(r.ok).to.be.false; expect(r.code).to.equal(503);
});
it('503 when the org is not yet visible / IMS errors (lag)', async () => {
  ims.getImsAdminOrganizations.rejects(new Error('not found'));
  const r = await verifyA5('x@AdobeID', 'A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg', ctx);
  expect(r.ok).to.be.false; expect(r.code).to.equal(503);
});
it('requires ORG_ADMIN when the response carries a role', async () => {
  ims.getImsAdminOrganizations.resolves([{ orgRef: 'A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg', role: 'ORG_MEMBER' }]);
  expect((await verifyA5('x@AdobeID', 'A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg', ctx)).code).to.equal(400);
});
```

- [ ] **Step 5: Implement `verifyA5`** in `src/support/abv-onboarding/a5.js` (matches spec §7 capability (3); the role check is conditional pending v4 schema confirmation):

```js
export async function verifyA5(subject, imsOrgId, context) {
  const { imsClient, log } = context;
  let orgs;
  try {
    orgs = await imsClient.getImsAdminOrganizations(subject); // api-service service token
  } catch (e) {
    log.info(`ABV A5: admin-orgs lookup failed for ${subject} (treating as not-yet-visible): ${e.message}`);
    return { ok: false, code: 503, message: 'A5 not yet verifiable' }; // BEP retries absorb IMS lag
  }
  const norm = (s) => String((s && (s.orgRef ?? s.imsOrgId)) ?? s ?? '').toLowerCase(); // orgRef shape TBC (see note)
  const target = String(imsOrgId).toLowerCase();
  const match = (orgs || []).find((o) => norm(o) === target);
  if (!match) return { ok: false, code: 503, message: 'imsOrgId absent from the admin-org list' }; // 503 not 400: can't tell IMS creation-lag from a wrong pairing; BEP retries, a permanently-wrong pairing ends at BEP CEILING dead-letter
  if (match.role && match.role !== 'ORG_ADMIN') return { ok: false, code: 400, message: 'subject is not ORG_ADMIN' }; // 400 requires role evidence
  return { ok: true };
}
```

> **Confirm (Open items):** the `admin_organizations/v4` element shape - `orgRef` may be a plain org-id string or an `{ ident, authSrc }` object - and that the endpoint accepts `subject` as its input. Normalize the compared value to whatever the real shape is. The compare is **case-insensitive** because `imsOrgId` is accepted in any case (Global Constraints); a strict `===` would drop a valid fact to the absent-from-list `503` path on a case mismatch.

- [ ] **Step 6: Write failing intake tests** - `test/controllers/event/abv-onboarding.test.js` (esmock `AccessControlUtil.fromContext`, `verifyA5`, `dispatchOnboarding`; mirror `fulfillment.test.js` for context shape):

```js
it('returns 202 and dispatches for an S2S consumer with the capability (A5 ok)', async () => {
  acl.hasS2SCapability.resolves({ allowed: true }); verifyA5.resolves({ ok: true });
  const resp = await controller.intake(ctxWith(validBody));
  expect(resp.status).to.equal(202); expect(dispatchStub).to.have.been.calledOnce;
});
it('returns 403 when the caller lacks the capability (admins included - no bypass)', async () => {
  acl.hasS2SCapability.resolves({ allowed: false });
  const resp = await controller.intake(ctxWith(validBody));
  expect(resp.status).to.equal(403); expect(dispatchStub).to.not.have.been.called;
});
it('returns 400 on a malformed fact and does not dispatch', async () => {
  acl.hasS2SCapability.resolves({ allowed: true });
  const resp = await controller.intake(ctxWith({ type: 'x' }));
  expect(resp.status).to.equal(400); expect(dispatchStub).to.not.have.been.called;
});
it('returns 400 when A5 reports a role showing non-admin and does not dispatch', async () => {
  acl.hasS2SCapability.resolves({ allowed: true }); verifyA5.resolves({ ok: false, code: 400, message: 'x' });
  const resp = await controller.intake(ctxWith(validBody));
  expect(resp.status).to.equal(400); expect(dispatchStub).to.not.have.been.called;
});
it('returns 503 when A5 is not yet visible and does not dispatch', async () => {
  acl.hasS2SCapability.resolves({ allowed: true }); verifyA5.resolves({ ok: false, code: 503, message: 'x' });
  const resp = await controller.intake(ctxWith(validBody));
  expect(resp.status).to.equal(503); expect(dispatchStub).to.not.have.been.called;
});
it('returns 503 (not 500/429) if the async dispatch fails', async () => {
  acl.hasS2SCapability.resolves({ allowed: true }); verifyA5.resolves({ ok: true }); dispatchStub.rejects(new Error('invoke failed'));
  const resp = await controller.intake(ctxWith(validBody));
  expect(resp.status).to.equal(503);
});
```

- [ ] **Step 7: Run → fail. Step 8: Implement `intake`** in `src/controllers/event/abv-onboarding.js`:

```js
import { accepted, badRequest, forbidden, serviceUnavailable } from '@adobe/spacecat-shared-http-utils';
import AccessControlUtil from '../../support/access-control-util.js';
import { CAP_ORGANIZATION_CREATE } from '../../routes/capability-constants.js';
import { validateFact } from '../../support/abv-onboarding/fact.js';
import { verifyA5 } from '../../support/abv-onboarding/a5.js';
import { dispatchOnboarding } from '../../support/abv-onboarding/dispatch.js';

export default function AbvOnboardingController() {
  const intake = async (context) => {
    const { log } = context;
    const requestId = context?.invocation?.id || 'unknown';
    // Layer-2 authorization FIRST - capability-ONLY, no admin bypass (spec G-AUTH: reject user + admin tokens).
    const acl = AccessControlUtil.fromContext(context);
    const s2s = await acl.hasS2SCapability(CAP_ORGANIZATION_CREATE);
    if (!s2s.allowed) {
      log.info(`[acl] Denied POST /event/abv-onboarding - reason=${s2s.reason || 'no-capability'} clientId=${s2s.clientId || 'n/a'} consumerId=${s2s.consumerId || 'n/a'} requestId=${requestId}`);
      return forbidden('Forbidden');
    }
    log.info(`[s2s] POST /event/abv-onboarding granted clientId=${s2s.clientId || 'n/a'} consumerId=${s2s.consumerId || 'n/a'} capability=${CAP_ORGANIZATION_CREATE} requestId=${requestId}`);
    const v = validateFact(context.data);
    if (!v.ok) return badRequest(v.message);
    // A5: re-verify the subject is an admin of imsOrgId. A bad fact is 400; IMS lag is 503 (BEP re-sends).
    const a5 = await verifyA5(v.fact.subject, v.fact.imsOrgId, context);
    if (!a5.ok) return a5.code === 503 ? serviceUnavailable(a5.message) : badRequest(a5.message);
    log.info(`ABV intake: accepted factId=${v.fact.factId} imsOrgId=${v.fact.imsOrgId} requestId=${requestId}`);
    try {
      await dispatchOnboarding(context.data, context); // async self-invoke of this function (raw body)
    } catch (e) {
      log.error(`ABV intake: failed to dispatch onboarding for factId=${v.fact.factId}: ${e.message}`);
      return serviceUnavailable('failed to dispatch onboarding'); // 503, never 429/500 - BEP re-sends the fact
    }
    return accepted({ status: 'accepted', imsOrgId: v.fact.imsOrgId, factId: v.fact.factId });
  };
  return { intake };
}
```

> Confirm `serviceUnavailable` exists in `@adobe/spacecat-shared-http-utils` (returns `503`); if not, build a `503` via the generic response helper. Do **not** use `internalServerError` (500) on the transient path.

- [ ] **Step 9: Run → pass. Step 10: Wire route + capability** - `src/routes/index.js` (map + params), `AbvOnboardingController()` in `src/index.js`, `CAP_ORGANIZATION_CREATE` in `capability-constants.js` + `required-capabilities.js`, and the `INTERNAL_ROUTES` entry in `facs-capabilities.js`. Add a route-match assertion in `test/routes/index.test.js`; run `test/routes/facs-capabilities.test.js` + the capability-drift/coverage test.
- [ ] **Step 11: OpenAPI** - add the `POST /event/abv-onboarding` path; `npm run docs:lint`.
- [ ] **Step 12: Commit** - `git commit -m "feat(abv): S2S fact-intake route (organization:create, capability-only) with A5 + validate-then-ack 202"`.

> **BEP as an S2S consumer:** BEP is registered as an S2S consumer (internal-org technical account in Sites Internal (prod) / ASO UAT2 (stage)) granted **only** `organization:create` for this route, and calls the **LLMO host** so the Fastly-set `x-product=LLMO`. Confirm the internal org holds an LLMO entitlement (Open items). BEP-side A2 / `ims-clients.md` Client C updates are Dominique's.

---

## Task 3: Background run via async self-invoke (Brandalf, in-process) + durable-claim idempotency

**Repo:** `spacecat-api-service`

**Design:** an async self-invoke of the api-service function, routed by `abvSelfInvokeRouter` before the auth wrappers (see the decision callout). Not an HTTP route (no internet request can match; only an IAM-authorized direct invoke) and not a separate Lambda. The router gets the fully assembled `context`. No SQS. Idempotency + concurrency ride on the **Aurora Postgres** per-`(org,domain)` claim (Task 1b) the executor acquires first (compare-and-set) and finalizes last.

**Outcome table** (acquire the claim FIRST; the guard runs only while we hold the lease):

| Condition | Push |
|---|---|
| Claim already `COMPLETED` (redelivery of a finished onboarding) | `ONBOARDED` from the claim's stored artifacts (no re-run, no guard call) |
| A live (unexpired) `IN_PROGRESS` claim held by another run (including an AWS retry after a hard crash) | **no push; throw** a retryable error. A successful original holder makes a duplicate's eventual OnFailure notification a false positive; the operator checks the claim before re-driving |
| Claim acquired (new / prior `FAILED`/`CONFLICT` / expired-lease reclaim), guard `isValid` → `performLlmoOnboarding` returns **with** an entitlement | finalize claim `COMPLETED`(artifacts) → `ONBOARDED` (+ `warning` (log.warn) + EMF metric if `requiredWorkFailed`; no inline re-submit) |
| Claim acquired, guard `!isValid` **but the existing site is owned by the TARGET org** (our own prior/partial run, or already-onboarded same org) | **resume**: run the idempotent `performLlmoOnboarding` (get-or-create) → `ONBOARDED` (the crash-recovery / lease-reclaim case; a "folder exists" for our own org is not a failure) |
| Claim acquired; guard/SharePoint lookup fails, onboarding throws, or the entitlement cannot yet be read | finalize the **local** claim `FAILED` to release the lease; **no BEP completion**; rethrow for AWS retry. The local status is reacquirable, not a BEP `FAILED` outcome |
| Claim acquired; guard `!isValid` AND a site exists under a **different real org** (owner not the target org, not `DEFAULT_ORGANIZATION_ID`/`ASO_DEMO_ORG`; includes target-org-not-created-yet) | finalize claim `CONFLICT` → `CONFLICT` |
| Claim acquired; guard proves a **definitive** block (e.g. existing site under the default/demo org) | finalize claim `FAILED` → BEP `FAILED(reason)` only if the condition is provably non-transient; treat unknown guard failures as retryable |

The claim is the idempotency layer: `COMPLETED` is written **last** (only after a successful run + artifacts), so a crash cannot yield a false `ONBOARDED`. A caught transient fault releases the lease locally before throwing; a **hard crash** leaves `IN_PROGRESS` and needs a re-entry **after lease expiry** (not a BEP re-send after `202`). AWS retries against the still-live lease must **throw**: once its retry budget is exhausted, the OnFailure destination retains the fact for operator re-drive *after* lease expiry. The operator checks whether the holder completed first so a concurrent duplicate is not re-driven unnecessarily. Lease expiry alone does not schedule work. Because a crashed run may already have created the SharePoint folder/site **under the target org**, the guard's `!isValid` ("already onboarded") for **our own org** means *resume*, not fail - `performLlmoOnboarding` is get-or-create. `CONFLICT` is only for a **different** real org. `readEntitlement` supplies `entitlementId` (`performLlmoOnboarding` does not return it).

**Files:**
- Create: `src/support/abv-onboarding/self-invoke.js` (`abvSelfInvokeRouter` - matches only non-HTTP `abv-onboarding-run` events, re-validates, calls `runOnboarding`; wired in `src/index.js` before the auth wrappers)
- Create: `src/support/abv-onboarding/executor.js` (`runOnboarding(fact, context)` - acquire claim → work → finalize → exactly one completion push). Consumes `dataAccess.AbvOnboardingClaim` (Task 1b).
- Modify: `src/controllers/llmo/llmo-onboarding.js` (`validateSiteNotOnboarded` catch) - add a typed `retryable: true` result for infrastructure validation failures; update its tests. Existing callers still read `isValid`/`error`.
- Modify: `src/support/abv-onboarding/dispatch.js` (`dispatchOnboarding` - the AWS SDK async self-invoke, unqualified)
- No new `package.json` scripts or bundle: the run ships with the existing api-service deploy.
- Test: `test/support/abv-onboarding/executor.test.js`, `test/support/abv-onboarding/dispatch.test.js`, `test/support/abv-onboarding/self-invoke.test.js`, and `test/abv-self-invoke-wiring.test.js` (drives the real `main` wrapper chain)

**Interfaces (reuse EXISTING helpers with their real signatures - do NOT re-implement):**
- `validateSiteNotOnboarded(baseURL, imsOrgId, dataFolder, context)` - **4 positional args** (`src/controllers/llmo/llmo-onboarding.js`), returns `{ isValid, error }` (never throws); needs `context.dataAccess` + `context.env` SharePoint creds + `DEFAULT_ORGANIZATION_ID`. Its catch currently returns `isValid: false` for **transient SharePoint/DB exceptions too**; add a typed `retryable: true` flag to that return (additive for existing callers), and treat any otherwise-unclassified rejection as retryable rather than matching error text or pushing `FAILED`. `dataFolder = generateDataFolder(baseURL, env.ENV)` (exported at `llmo-onboarding.js:403`).
- `performLlmoOnboarding(params, context, say = () => {})` where `params = { domain, baseURL, brandName, imsOrgId }`; returns `{ site, siteId, organizationId, baseURL, dataFolder, detectedCdn, message, brandActivation? }` (`brandActivation.requiredWorkFailed` = DRS degraded). Does NOT return an entitlement id. **Get-or-create / idempotent** (find-or-create Org/Site), so it is safe to re-run on a reclaim.
- `Organization.findByImsOrgId(imsOrgId)`, `Site.findByBaseURL(baseURL)` (dataAccess).
- Entitlement read: `const tc = await TierClient.createForSite(context, site, EntitlementModel.PRODUCT_CODES.LLMO); const { entitlement } = await tc.checkValidEntitlement(); entitlement?.getId();` (returns `{}` when none).
- `AbvOnboardingClaim.acquire({ imsOrgId, baseURL, factId, leaseMs, holder })` / `.finalize(claim, { status, artifacts?, reason? })` (Task 1b; the model mints `holder`).
- `triggerBrandProfileAgent({ context, site, reason })` (`src/support/brand-profile-trigger.js`) - best-effort.
- `triggerBrandalfOnboardingJob({ drsClient, log, imsOrgId, companyWebsite, onboardingMode, ... })` - the DRS Brandalf submit **already called inside `performLlmoOnboarding`** (`llmo-onboarding.js:181`). It **takes `drsClient` as a parameter** - the **caller** builds it via `DrsClient.createFrom(context)` and passes it in (with `log`/`imsOrgId`/`companyWebsite`/`onboardingMode`); it does not take a `baseURL`. The executor does **NOT** re-invoke it inline (Task 3 Step 3 rationale + the spec-§5.1 delta); a degraded submission (`requiredWorkFailed`) is surfaced via a `log.warn` + an EMF metric (**no reconciler exists in-repo today** - see Open items).
- `pushCompletion` (Task 4).
- Produces: `dispatchOnboarding(body, context) -> Promise<void>` (async self-invoke of the api-service function, unqualified; resolves once AWS accepts). `runOnboarding(fact, context) -> Promise<void>` (pushes exactly once for a definitive outcome, **no** completion for an unexpected/transient error, then throws for AWS retry).

- [ ] **Step 1: Write failing executor tests** (stub the reused helpers + `pushCompletion`; one test drives the REAL `validateSiteNotOnboarded` with only SharePoint + dataAccess stubbed, to prove the 4-arg call + typed retryability). Build `ctx` (incl. `ctx.env` with `DEFAULT_ORGANIZATION_ID`, `ABV_CLAIM_LEASE_MS`, `ABV_EXECUTOR_TIMEOUT_MS`) + stubs in `beforeEach` on a per-test sandbox (repo CLAUDE.md rule). `ASO_DEMO_ORG` is the imported module constant, not an env var.

```js
const site = (orgId) => ({ getId: () => 's1', getOrganizationId: () => orgId });
const ent = { getId: () => 'e1' };
const acquired = { acquired: true, claim: { imsOrgId: fact.imsOrgId, baseURL: fact.baseURL, holder: 'h1' } };

it('claim already COMPLETED -> idempotent ONBOARDED from stored artifacts, no run', async () => {
  AbvOnboardingClaim.acquire.resolves({ acquired: false, claim: { status: 'COMPLETED', artifacts: { siteId: 's1', entitlementId: 'e1' } } });
  await runOnboarding(fact, ctx);
  expect(validateSiteNotOnboarded).to.not.have.been.called;
  expect(performLlmoOnboarding).to.not.have.been.called;
  expect(pushCompletion).to.have.been.calledOnceWithMatch({ status: 'ONBOARDED', artifacts: { siteId: 's1', entitlementId: 'e1' }, correlationId: fact.factId });
});
it('live IN_PROGRESS claim -> no run, NO push, retryable function error', async () => {
  AbvOnboardingClaim.acquire.resolves({ acquired: false, claim: { status: 'IN_PROGRESS' } });
  await expect(runOnboarding(fact, ctx)).to.be.rejectedWith(/in progress/);
  expect(performLlmoOnboarding).to.not.have.been.called;
  expect(pushCompletion).to.not.have.been.called;
});
it('acquired, guard valid -> onboards, finalizes COMPLETED, pushes ONBOARDED', async () => {
  AbvOnboardingClaim.acquire.resolves(acquired);
  Site.findByBaseURL.resolves(null); Organization.findByImsOrgId.resolves({ getId: () => 'o1' });
  validateSiteNotOnboarded.resolves({ isValid: true });
  performLlmoOnboarding.resolves({ site: {}, siteId: 's1', organizationId: 'o1', brandActivation: {} });
  checkValidEntitlement.resolves({ entitlement: ent });
  await runOnboarding(fact, ctx);
  expect(AbvOnboardingClaim.finalize).to.have.been.calledOnceWithMatch(acquired.claim, { status: 'COMPLETED', artifacts: { siteId: 's1', entitlementId: 'e1' } });
  expect(pushCompletion).to.have.been.calledOnceWithMatch({ status: 'ONBOARDED', artifacts: { siteId: 's1', entitlementId: 'e1' } });
});
it('reclaim after crash - guard invalid but site owned by the TARGET org -> RESUME (onboards), ONBOARDED not FAILED', async () => {
  AbvOnboardingClaim.acquire.resolves(acquired);
  Site.findByBaseURL.resolves(site('o1')); Organization.findByImsOrgId.resolves({ getId: () => 'o1' });
  validateSiteNotOnboarded.resolves({ isValid: false, error: 'data folder already exists' });
  performLlmoOnboarding.resolves({ site: {}, siteId: 's1', organizationId: 'o1', brandActivation: {} });
  checkValidEntitlement.resolves({ entitlement: ent });
  await runOnboarding(fact, ctx);
  expect(performLlmoOnboarding).to.have.been.calledOnce;
  expect(pushCompletion).to.have.been.calledOnceWithMatch({ status: 'ONBOARDED' });
});
it('requiredWorkFailed -> ONBOARDED with a warning (no inline Brandalf re-submit), never FAILED', async () => {
  AbvOnboardingClaim.acquire.resolves(acquired);
  Site.findByBaseURL.resolves(null); Organization.findByImsOrgId.resolves({ getId: () => 'o1' });
  validateSiteNotOnboarded.resolves({ isValid: true });
  performLlmoOnboarding.resolves({ site: {}, siteId: 's1', organizationId: 'o1', brandActivation: { requiredWorkFailed: true } });
  checkValidEntitlement.resolves({ entitlement: ent });
  await runOnboarding(fact, ctx);
  expect(pushCompletion).to.have.been.calledOnceWithMatch({ status: 'ONBOARDED', warning: sinon.match.string });
});
it('onboarding returns without an entitlement -> release local claim, throw, no BEP FAILED', async () => {
  AbvOnboardingClaim.acquire.resolves(acquired);
  Site.findByBaseURL.resolves(null); Organization.findByImsOrgId.resolves({ getId: () => 'o1' });
  validateSiteNotOnboarded.resolves({ isValid: true });
  performLlmoOnboarding.resolves({ site: {}, siteId: 's1', organizationId: 'o1', brandActivation: {} });
  checkValidEntitlement.resolves({});
  await expect(runOnboarding(fact, ctx)).to.be.rejected;
  expect(AbvOnboardingClaim.finalize).to.have.been.calledOnceWithMatch(acquired.claim, { status: 'FAILED' });
  expect(pushCompletion).to.not.have.been.called;
});
it('performLlmoOnboarding throws -> release local claim and rethrow, no BEP FAILED', async () => {
  AbvOnboardingClaim.acquire.resolves(acquired);
  Site.findByBaseURL.resolves(null); Organization.findByImsOrgId.resolves({ getId: () => 'o1' });
  validateSiteNotOnboarded.resolves({ isValid: true }); performLlmoOnboarding.rejects(new Error('boom'));
  await expect(runOnboarding(fact, ctx)).to.be.rejectedWith('boom');
  expect(AbvOnboardingClaim.finalize).to.have.been.calledOnceWithMatch(acquired.claim, { status: 'FAILED' });
  expect(pushCompletion).to.not.have.been.called;
});
it('transient guard error (isValid: false) -> release local claim and rethrow', async () => {
  AbvOnboardingClaim.acquire.resolves(acquired);
  Site.findByBaseURL.resolves(null); Organization.findByImsOrgId.resolves({ getId: () => 'o1' });
  validateSiteNotOnboarded.resolves({ isValid: false, retryable: true, error: 'validation unavailable' });
  await expect(runOnboarding(fact, ctx)).to.be.rejected;
  expect(AbvOnboardingClaim.finalize).to.have.been.calledOnceWithMatch(acquired.claim, { status: 'FAILED' });
  expect(performLlmoOnboarding).to.not.have.been.called;
  expect(pushCompletion).to.not.have.been.called;
});
it('guard invalid, site under a different real org -> finalize CONFLICT, push CONFLICT, no run', async () => {
  AbvOnboardingClaim.acquire.resolves(acquired);
  Site.findByBaseURL.resolves(site('other')); Organization.findByImsOrgId.resolves({ getId: () => 'o1' });
  validateSiteNotOnboarded.resolves({ isValid: false, error: '... different organization.' });
  await runOnboarding(fact, ctx);
  expect(performLlmoOnboarding).to.not.have.been.called;
  expect(pushCompletion).to.have.been.calledOnceWithMatch({ status: 'CONFLICT' });
});
it('guard invalid, target org not created yet + site under a real org -> CONFLICT', async () => {
  AbvOnboardingClaim.acquire.resolves(acquired);
  Site.findByBaseURL.resolves(site('other')); Organization.findByImsOrgId.resolves(null);
  validateSiteNotOnboarded.resolves({ isValid: false, error: '... different organization.' });
  await runOnboarding(fact, ctx);
  expect(pushCompletion).to.have.been.calledOnceWithMatch({ status: 'CONFLICT' });
});
it('guard definitively blocked by a demo-org site -> FAILED not CONFLICT', async () => {
  AbvOnboardingClaim.acquire.resolves(acquired);
  Site.findByBaseURL.resolves(site(ASO_DEMO_ORG)); Organization.findByImsOrgId.resolves({ getId: () => 'o1' });
  validateSiteNotOnboarded.resolves({ isValid: false, error: 'blocked' });
  await runOnboarding(fact, ctx);
  expect(pushCompletion).to.have.been.calledOnceWithMatch({ status: 'FAILED' });
});
it('finalize throws before push (crash) -> propagates, NO push (lease-expiry reclaim later)', async () => {
  AbvOnboardingClaim.acquire.resolves(acquired);
  Site.findByBaseURL.resolves(null); Organization.findByImsOrgId.resolves({ getId: () => 'o1' });
  validateSiteNotOnboarded.resolves({ isValid: true });
  performLlmoOnboarding.resolves({ site: {}, siteId: 's1', organizationId: 'o1', brandActivation: {} });
  checkValidEntitlement.resolves({ entitlement: ent });
  AbvOnboardingClaim.finalize.rejects(new Error('db down'));
  await expect(runOnboarding(fact, ctx)).to.be.rejected;
  expect(pushCompletion).to.not.have.been.called;
});
it('retry with live IN_PROGRESS claim after hard crash -> throw, OnFailure then post-lease re-drive', async () => {
  AbvOnboardingClaim.acquire.resolves({ acquired: false, claim: { status: 'IN_PROGRESS' } });
  await expect(runOnboarding(fact, ctx)).to.be.rejectedWith(/in progress/);
  expect(performLlmoOnboarding).to.not.have.been.called;
  expect(pushCompletion).to.not.have.been.called;
  // AWS must see a function error; assert OnFailure retains the fact after retry exhaustion.
});
it('fails fast on a non-numeric ABV_CLAIM_LEASE_MS, or a lease <= executor timeout', async () => {
  ctx.env.ABV_CLAIM_LEASE_MS = 'nope';
  await expect(runOnboarding(fact, ctx)).to.be.rejectedWith(/ABV_CLAIM_LEASE_MS/);
  ctx.env.ABV_CLAIM_LEASE_MS = '900000'; delete ctx.env.ABV_EXECUTOR_TIMEOUT_MS; // fail closed on unset timeout
  await expect(runOnboarding(fact, ctx)).to.be.rejectedWith(/ABV_EXECUTOR_TIMEOUT_MS/);
  ctx.env.ABV_CLAIM_LEASE_MS = '1000'; ctx.env.ABV_EXECUTOR_TIMEOUT_MS = '2000';
  await expect(runOnboarding(fact, ctx)).to.be.rejectedWith(/exceed the executor timeout/);
  expect(AbvOnboardingClaim.acquire).to.not.have.been.called;
});
it('drives the REAL validateSiteNotOnboarded (SharePoint + dataAccess stubbed) -> confirms the 4-arg call + mapping', async () => {
  // wire the real guard (not a stub); assert it is invoked as (baseURL, imsOrgId, dataFolder, context)
  // and that a folder-exists (same org) resumes, a different-org maps to CONFLICT, a valid result onboards.
});
```

- [ ] **Step 2: Run → fail. Step 3: Implement `runOnboarding`** in `executor.js` - compute a single `outcome`, then push once:

```js
import { ASO_DEMO_ORG } from '../../controllers/llmo/llmo-onboarding.js'; // exported module constant (confirm path); NOT an env var

// derive the requiredWorkFailed cause from the gate's own fields (llmo-onboarding.js:1651-1653; the result shape is at :1656-1664)
function requiredWorkFailedCause(brandActivation = {}) {
  const brandalf = brandActivation.brandalfTriggered === false;
  const prompt = Boolean(brandActivation.promptSuggestionSchedulesTimedOut)
    || Boolean(brandActivation.promptSuggestionSchedules?.some((r) => r.status === 'failed'));
  if (brandalf && prompt) return 'Both';
  if (brandalf) return 'Brandalf';
  if (prompt) return 'PromptSuggestion';
  return 'Unknown';
}

// runs performLlmoOnboarding (+ best-effort hooks) and maps to a terminal outcome
async function finishOnboarding(fact, context) {
  const { log, env } = context; // env needed for the EMF metric's environment (was out of scope)
  const result = await performLlmoOnboarding(
    { domain: fact.domain, baseURL: fact.baseURL, brandName: fact.brandName, imsOrgId: fact.imsOrgId }, context,
  );
  try { await triggerBrandProfileAgent({ context, site: result.site, reason: 'abv-onboarding' }); }
  catch (hookErr) { log.warn(`ABV: brand-profile trigger failed for ${result.siteId}: ${hookErr.message}`); }
  let warning;
  if (result.brandActivation?.requiredWorkFailed) {
    // `performLlmoOnboarding` already attempts the Brandalf submit (best-effort); `requiredWorkFailed`
    // means it was degraded. We do NOT hand-roll an immediate re-submit here, deliberately:
    //  (a) `requiredWorkFailed` is broader than "Brandalf submission failed", so a blind re-submit risks a
    //      duplicate or wrong-mode DRS job; and
    //  (b) the real `triggerBrandalfOnboardingJob` TAKES `drsClient` as a param (the caller builds it via
    //      `DrsClient.createFrom(context)`) plus `{ log, imsOrgId, companyWebsite, onboardingMode, ... }`
    //      (llmo-onboarding.js:181) - not `context.drsClient`/`baseURL`; reconstructing that here is fragile.
    // Instead: push ONBOARDED (the landing artifacts already exist) with a warning + an EMF metric.
    // >>> DECIDED Phase-1 DELTA from spec §5.1 (which calls for an explicit re-submit): accept the interim gap.
    //     There is NO Brandalf reconciler in-repo today - the prompt-suggestion reconciler (llmo-onboarding.js:52)
    //     is PAID-only (line 1649) and does not cover FREE_TRIAL ABV - so Phase-1 recovery is an OPS RE-TRIGGER
    //     off the alarm (runbook). Consistent with simplification #3 (ONBOARDED does not gate on DRS). A correct
    //     inline re-submit (drsClient = DrsClient.createFrom(context), Brandalf-specific gate) is a follow-up. <<<
    const cause = requiredWorkFailedCause(result.brandActivation); // 'Brandalf' | 'PromptSuggestion' | 'Both'
    log.warn(`ABV: required onboarding work degraded for ${result.siteId} (${cause}, requiredWorkFailed); pushing ONBOARDED, prompts pending`);
    // Definite Phase-1 signal is the log.warn above; also emit an EMF metric so on-call sees it.
    // import { emitMetric, resolveEnvironment } from '../support/metrics-emf.js'. Real signature:
    // emitMetric({ name, value, unit, dimensions }, { environment, namespace }) - metrics-emf.js:64 (cf. brands.js);
    // resolveEnvironment (metrics-emf.js:34) reads AWS_ENV first. Repo convention: `Mysticat/<Domain>` namespace +
    // PascalCase names/dimension keys, else Mysticat/* dashboards+alarms miss it. siteId stays in the log (high cardinality).
    emitMetric(
      { name: 'AbvOnboardingRequiredWorkFailed', value: 1, unit: 'Count', dimensions: { Cause: cause } },
      { environment: resolveEnvironment(env), namespace: 'Mysticat/AbvOnboarding' },
    );
    warning = `prompts pending (${cause} generation degraded)`;
  }
  const { entitlement } = await readEntitlement(context, result.site);
  if (!entitlement) throw new Error('onboarding returned without an entitlement'); // cannot prove a definitive failure
  return { status: 'ONBOARDED', artifacts: { siteId: result.siteId, entitlementId: entitlement.getId() }, ...(warning ? { warning } : {}) };
}

export async function runOnboarding(fact, context) {
  const { log, env, dataAccess } = context;
  const { AbvOnboardingClaim, Site, Organization } = dataAccess;
  const leaseMs = Number(env.ABV_CLAIM_LEASE_MS); // Vault gives a string
  const timeoutMs = Number(env.ABV_EXECUTOR_TIMEOUT_MS);
  if (!Number.isFinite(leaseMs) || leaseMs <= 0) throw new Error(`invalid ABV_CLAIM_LEASE_MS: ${env.ABV_CLAIM_LEASE_MS}`);
  // Fail CLOSED - do NOT skip the lease-vs-timeout check when the timeout is unset.
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error(`invalid/missing ABV_EXECUTOR_TIMEOUT_MS: ${env.ABV_EXECUTOR_TIMEOUT_MS}`);
  if (leaseMs <= timeoutMs) throw new Error(`ABV_CLAIM_LEASE_MS (${leaseMs}) must exceed the executor timeout (${timeoutMs})`);
  const pushOnce = (o) => pushCompletion({ imsOrgId: fact.imsOrgId, correlationId: fact.factId, ...o }, context);

  // 1) Acquire the durable per-(org,domain) claim (Task 1b). Compare-and-set: succeeds for no-claim,
  //    a FAILED/CONFLICT claim (retry), or an EXPIRED-lease IN_PROGRESS (crashed holder). NEVER a COMPLETED claim.
  const acq = await AbvOnboardingClaim.acquire({
    imsOrgId: fact.imsOrgId, baseURL: fact.baseURL, factId: fact.factId, leaseMs,
  });
  if (!acq.acquired) {
    if (acq.claim.status === 'COMPLETED') return pushOnce({ status: 'ONBOARDED', artifacts: acq.claim.artifacts });
    log.info(`ABV: onboarding already in progress for ${fact.imsOrgId}/${fact.baseURL}; deferring to the holder`);
    throw new Error(`ABV onboarding in progress for ${fact.imsOrgId}/${fact.baseURL}`);
  }

  // We hold the lease. validateSiteNotOnboarded reports infrastructure errors
  // as isValid:false with retryable:true; do not turn those into BEP FAILED.
  let outcome;
  try {
    const existing = await Site.findByBaseURL(fact.baseURL);
    const org = await Organization.findByImsOrgId(fact.imsOrgId);
    const dataFolder = generateDataFolder(fact.baseURL, env.ENV);
    const check = await validateSiteNotOnboarded(fact.baseURL, fact.imsOrgId, dataFolder, context);
    if (check.isValid) {
      outcome = await finishOnboarding(fact, context);
    } else {
      if (check.retryable) throw new Error(check.error);
      const owner = existing?.getOrganizationId();
      const sameTargetOrg = Boolean(existing) && owner === org?.getId();
      const differentRealOrg = Boolean(existing) && !sameTargetOrg
        && owner !== env.DEFAULT_ORGANIZATION_ID && owner !== ASO_DEMO_ORG;
      if (differentRealOrg) {
        outcome = { status: 'CONFLICT', reason: check.error }; // another tenant owns the domain
      } else if (sameTargetOrg) {
        // Reclaim: our OWN prior/partial run (a reclaimed crash, or already-onboarded same org). The
        // "folder exists" guard rejection is not a failure for us - resume via idempotent get-or-create.
        outcome = await finishOnboarding(fact, context);
      } else if (existing && (owner === env.DEFAULT_ORGANIZATION_ID || owner === ASO_DEMO_ORG)) {
        outcome = { status: 'FAILED', reason: check.error }; // definitive default/demo-org block
      } else {
        throw new Error(check.error); // unknown guard rejection: not proven definitive
      }
    }
  } catch (e) {
    log.error(`ABV onboarding attempt failed for factId=${fact.factId}: ${e.message}`);
    // Local FAILED is reacquirable: release this attempt's holder/lease BEFORE
    // rethrowing for AWS retry. Never send BEP FAILED for an unknown/transient error.
    await AbvOnboardingClaim.finalize(acq.claim, { status: 'FAILED', reason: 'retryable executor error' });
    throw e;
  }

  // 2) Finalize the claim FIRST (durable terminal record; holder+lease fenced), THEN push. finalize maps
  //    ONBOARDED->COMPLETED. If finalize throws, no completion is pushed; a post-202
  //    hard failure needs a re-entry after lease expiry (see Open items).
  await AbvOnboardingClaim.finalize(acq.claim, {
    status: outcome.status === 'ONBOARDED' ? 'COMPLETED' : outcome.status,
    ...(outcome.artifacts ? { artifacts: outcome.artifacts } : {}),
    ...(outcome.reason ? { reason: outcome.reason } : {}),
  });
  return pushOnce(outcome);
}

// read the org's LLMO entitlement for entitlementId (performLlmoOnboarding does not return it). Creates nothing.
async function readEntitlement(context, site) {
  const tc = await TierClient.createForSite(context, site, EntitlementModel.PRODUCT_CODES.LLMO);
  return tc.checkValidEntitlement(); // { entitlement?, siteEnrollment? }
}
```

- [ ] **Step 4: Run → pass.**
- [ ] **Step 4a: Verify retry safety** - assert the real guard marks a SharePoint/DB exception `retryable: true`; a caught transient finalizes only the local claim `FAILED`, throws, and sends no BEP completion; an AWS retry re-acquires that claim and succeeds. Simulate a hard crash with an unexpired `IN_PROGRESS` claim: each AWS retry must throw, and after exhaustion the OnFailure destination (launch gate; verify once configured) must retain the fact. Re-drive manually only after lease expiry and after checking the claim is not already `COMPLETED`. A concurrent duplicate can produce a false OnFailure; do **not** treat an `ONBOARD_UNCONFIRMED` deadline as a re-drive.
- [ ] **Step 5: Implement the pre-auth router.** `src/support/abv-onboarding/self-invoke.js`: `abvSelfInvokeRouter(fn)` returns `fn(request, context)` unless `context.invocation.event` is a non-HTTP event (no `requestContext`) with `type: 'abv-onboarding-run'`; then it runs `validateFact(event.fact)` (invalid -> log + `400`, acknowledged, no retry) and `await runOnboarding(v.fact, context)`. Wire it in `src/index.js` as `wrappedMain.with(abvSelfInvokeRouter).with(localCORSWrapper)...`. **Validation gate:** a wiring test on the real `main` proves (a) the event runs without credentials, (b) a throw from `runOnboarding` propagates out of `main` (a **function error**, so AWS's 2 retries fire), and (c) an HTTP request with the same body still gets `401`.
- [ ] **Step 6: Implement `dispatchOnboarding`** (`dispatch.js`): `new LambdaClient({ region }).send(new InvokeCommand({ FunctionName: env.AWS_LAMBDA_FUNCTION_NAME, InvocationType: 'Event', Payload: <utf8 JSON of { type: 'abv-onboarding-run', fact }> }))`, **unqualified** (the role may invoke only the unqualified ARN). Assert `InvocationType: 'Event'`, the function name, no `Qualifier`, and the payload. Async event-invoke config stays at AWS's **default `MaximumRetryAttempts=2`** (the lease + `holder` fence duplicates); a max event age + `OnFailure` destination/alarm on the api-service function are a **launch gate** (not yet configured; see the decision callout).
- [ ] **Step 7: Run → pass; coverage >= 90% on new files.**
- [ ] **Step 8: Commit** - `git commit -m "feat(abv): background onboarding run via async self-invoke with durable Postgres-claim idempotency"`.

---

## Task 4: Completion push to BEP

**Repo:** `spacecat-api-service`

**Files:**
- Create: `src/support/abv-onboarding/completion.js` (`pushCompletion`)
- Test: `test/support/abv-onboarding/completion.test.js` (`nock` for BEP)

**Interfaces:**
- Produces: `pushCompletion({ imsOrgId, status, artifacts?, reason?, warning?, correlationId }, context) -> Promise<void>`. `POST {env.BEP_ONBOARDING_COMPLETE_URL}/provisioning/onboarding-complete` with the existing api-service IMS **service token** (`imsClient.getServiceAccessToken()`); its Dev client ID must be sent to Dominique for allowlisting and the token must carry `system` scope and an `@AdobeService` user ID. A dedicated service-token client can replace it after the demo. BEP's `CompletionSignal` rejects extra fields (`extra="forbid"`): the **body** contains only `specVersion`, `imsOrgId`, `status`, `occurredAt`, optional `artifacts`/`reason`/`correlationId` per A4; `warning` is logged, `context.invocation.id` goes in an `x-invocation-id` header, and **no `completedAt`** is sent. Retry `429` (honor `Retry-After`) and `5xx`/network errors with capped backoff and a total budget below the Lambda timeout; non-`429` `4xx` are contract/auth errors, logged and metered without an automatic retry. Exhausted transient retries throw + emit EMF. `correlationId = factId`.

- [ ] **Step 1: Write failing tests** - (a) `ONBOARDED` body includes `siteId`+`entitlementId`+`correlationId` with no extra fields (`warning` logged, invocation ID header, no `completedAt`); (b) `5xx` then `202` → retried then succeeds; (c) non-`429` `4xx` → no retry, logged, **does NOT throw**; (d) `429` with `Retry-After` → wait within the bounded budget and retry, then accept `202`; (e) persistent `429`/`5xx` → stop after the bounded budget and **throw**.

```js
it('posts ONBOARDED with artifacts and correlationId', async () => {
  const scope = nock(BEP).post('/provisioning/onboarding-complete', (b) =>
    b.status === 'ONBOARDED' && b.artifacts.siteId === 's1' && b.correlationId === 'f-1').reply(202);
  await pushCompletion({ imsOrgId, status: 'ONBOARDED', artifacts: { siteId: 's1', entitlementId: 'e1' }, correlationId: 'f-1' }, ctx);
  expect(scope.isDone()).to.be.true;
});
```

- [ ] **Step 2: Run → fail. Step 3: Implement** `pushCompletion` (fetch + bounded retry loop; mint/read the ABV completion-push S2S token; EMF on exhaustion). **Step 4: Run → pass.**
- [ ] **Step 5: Commit** - `git commit -m "feat(abv): completion push to BEP onboarding-complete"`.

---

## Task 5: Integration test + docs

**Repo:** `spacecat-api-service`

**Files:**
- Create: `test/it/shared/tests/abv-onboarding.js` + `test/it/postgres/abv-onboarding.test.js` (wiring); seed IDs in `test/it/shared/seed-ids.js`; seed data in `test/it/postgres/seed-data/` (incl. the `abv_onboarding_claims` table)
- Modify/add: `docs/abv-onboarding-intake.md` (operator note; link the contract)

- [ ] **Step 1: Write the IT** (the async invoke is not real in IT, so exercise the intake and `runOnboarding` directly):
  - (a) **Intake:** POST a valid fact to `POST /event/abv-onboarding` as an S2S consumer holding `organization:create`, **mocking the Lambda invoke** (`aws-sdk-client-mock`) and stubbing `getImsAdminOrganizations` to return the org; assert `202` and `InvokeCommand` sent with `InvocationType:'Event'`, the api-service function name and no qualifier. Assert: capability-less caller → `403`; no/bad token → `401`/`403`; A5 not-admin → `400`; A5 not-visible → `503`; malformed → `400`.
  - (b) **Executor happy path:** call `runOnboarding(fact, context)` (stub BEP with `nock`); assert Org/Site/Entitlement/`SiteEnrollment` for the fact's `imsOrgId`, the site enabled, an `ONBOARDED` push, and a `COMPLETED` claim.
  - (c) **Redelivery/idempotency:** run (b) again; assert a second `ONBOARDED` with the same `correlationId`, that `performLlmoOnboarding`/`validateSiteNotOnboarded` were **NOT** called (short-circuited by the `COMPLETED` claim), and no duplicate `SiteEnrollment`.
  - (d) **Foreign-org domain:** seed the domain under a different org; assert a `CONFLICT` push and no onboarding.
  - (e) **Transient failure:** make the guard's SharePoint/DB lookup fail; assert local claim `FAILED` is reacquirable, the executor throws, **no** BEP `FAILED` is sent, and a retry can resume under the same `factId`. BEP first-completion-wins is not a retry mechanism.
- [ ] **Step 1a: Exercise BEP Dev when the integration is wired** - `bep-dev.adobe.io` resolves and `/provisioning/onboarding-complete` responds `401` without a token today; once Dominique allowlists the deployed api-service IMS-stage service client ID, verify its token has `system` scope and test a real Dev completion with `siteId`/`entitlementId`. A different later outcome must be rejected with `409`; a `429` must be retried per `Retry-After`. Keep `nock` for deterministic unit/IT coverage; do not treat a local stub as G3/G4 coverage.
- [ ] **Step 2: Run the IT suite** - `npx mocha --require test/it/postgres/harness.js --timeout 30000 'test/it/postgres/**/*.test.js'`.
- [ ] **Step 3: Full gate** - `npm run lint`; `npm test` (coverage >= 90%); `npm run docs:lint`; `npm run build`.
- [ ] **Step 4: Commit** - `git commit -m "test(abv): integration coverage for fact-intake onboarding"`.

---

## Task 6: Offboard invalidates the claim (safeguard)

**Repo:** `spacecat-api-service`

Round-9 gap (spec §8 safeguard): a `COMPLETED` claim is permanent, so an offboard followed by a re-onboard would falsely short-circuit to `ONBOARDED`. Re-onboard-after-offboard is out of Phase-1 scope, but the offboard flow must **invalidate the claim** so the short-circuit can't misfire.

**Files:**
- Modify: the LLMO offboard handler (`llmoController.offboardCustomer` in `src/controllers/llmo/llmo.js` - the `POST /sites/:siteId/llmo/offboard` path) - after a successful offboard, call `dataAccess.AbvOnboardingClaim.invalidate({ imsOrgId, baseURL })` for the site's org + baseURL (best-effort; log on failure, do not fail the offboard).
- Test: extend the offboard controller test - assert `invalidate` is called with the site's `(imsOrgId, baseURL)` after offboard; assert an `invalidate` failure is swallowed (offboard still succeeds).

- [ ] **Step 1: Write the failing test** (offboard → `invalidate` called; `invalidate` throws → offboard still returns success, warning logged).
- [ ] **Step 2-3: Implement + run → pass.**
- [ ] **Step 4: Commit** - `git commit -m "feat(abv): offboard invalidates the onboarding claim (re-onboard safeguard)"`.

---

## Open items (carry from the spec; not blockers to starting)

- **Intake route name.** `POST /event/abv-onboarding` is proposed (follows the `/event/*` convention); confirm with the API owners (spec §10 lists the route name as the only remaining intake detail).
- **BEP as an S2S consumer.** BEP is registered as an S2S consumer (internal-org TA in Sites Internal prod / ASO UAT2 stage) granted **only** `organization:create`, presenting a SpaceCat S2S JWT minted via `/auth/s2s/login` on the **LLMO host**. BEP-side A2 + `ims-clients.md` Client C updates and the transport move (org-less Service Token → TA credential + `/auth/s2s/login`, fresh session per send) are Dominique's.
- **Internal-org LLMO entitlement.** The internal fact-emitter org must hold an **LLMO** entitlement (the host-set `x-product`), else `/auth/s2s/login` hard-fails `401` - a one-time provisioning step.
- **A5 v4 response schema.** Confirm whether `/ims/admin_organizations/v4` carries a per-org role field (if so, promote the conditional `ORG_ADMIN` check in `a5.js` to a fixed rule) **and** the element shape (`orgRef` string vs `{ ident, authSrc }` object) + whether the endpoint accepts `subject` as input - normalize the compared value accordingly. Also confirm api-service's IMS **service** credential is scoped to call `admin_organizations/v4` (api-service today only calls `admin_profile`; auth-service already calls `admin_organizations`).
- **Dev IMS environment (launch gate).** Verify the environment-matrix paths **in deployed config**, not just in the S2S guide: BEP Dev's IMS-stage org/subject, SpaceCat dev `/api/ci` S2S login, and api-service's `IMS_HOST`/existing IMS-stage **service-token** client for A5 and completion must all match. The `IMS_CLIENT_ID` in SpaceCat dev Vault is `aem-project-collab-service` (shared with Dominique for the BEP Dev allowlist); **still verify** the executor actually mints a token with an `@AdobeService` user ID and `system` scope, without sharing the token/code/secret. A dedicated client is **post-demo hardening** and must itself be a service-token client, not an OAuth S2S technical account.
- **Self-invoke wiring (updated 2026-09-30).** Verify in dev that the self-invoke payload reaches `abvSelfInvokeRouter` via `context.invocation.event` and that a thrown run records a function error. The role already allows the unqualified invoke (no IAM change). Follow-ups: pin the alias (`function:spacecat-services--api-service:*` in `spacecat-policy-lambda-invoke`, spacecat-infrastructure) so dev background runs don't execute another branch's `$LATEST`; **launch gate (not yet configured):** a max event age + an `OnFailure` destination/alarm on the api-service function (only affects async invokes), required before real prod traffic. Keep `ABV_CLAIM_LEASE_MS` **above** `ABV_EXECUTOR_TIMEOUT_MS` (the api-service Lambda timeout, `900000`), asserted in Task 3. No executor CI deploy step is needed.
- **Transient vs terminal failure classification (Task 3 correctness gate).** BEP's first completion wins; once BEP records `FAILED`, a later `ONBOARDED` is `409` (see `brand-experience-provisioner/app/outbox/model.py`, `completion_decision`). The current #36 catch-all finalizes and pushes `FAILED` for every exception; fix the implementation to follow the Task 3 sketch: on an unexpected error, release the **local** claim by holder-fenced finalize(`FAILED`), rethrow, and **never** push BEP `FAILED`. Update `validateSiteNotOnboarded` to distinguish its caught infrastructure exceptions from definitive blocks without parsing messages; do not turn a missing entitlement read into a definitive failure. A BEP `FAILED` push is permissible only for a proven, nonrecoverable condition.
- **Post-`202` hard-crash recovery (launch gate, not fixed by catch-all).** A timeout/crash or failed claim-finalize cannot release an `IN_PROGRESS` lease; AWS's two retries may arrive **before** expiry. The live-lease branch must **throw**, not return success: retry exhaustion sends the fact to the async OnFailure destination once it is configured (launch gate; until then the fact is lost on our side, BEP does not re-send by `factId` in the Phase-1 happy path, and recovery is a manual re-invoke with the fact reconstructed out of band). An operator verifies the claim is not `COMPLETED`, waits until the lease has expired, then re-invokes the executor with that fact. A concurrent duplicate can generate an OnFailure despite a successful original; inspect the claim before acting. Verify the function-error behavior, OnFailure retention, alarm and runbook with the configured lease/event-age budget before launch. BEP never re-sends after `202`, and its deadline does not schedule another attempt; the fake-based demo remains the fallback if the re-drive is not ready.
- **Same-org resume guard.** The resume path (guard `!isValid` + site owned by the target org) re-runs `performLlmoOnboarding` for an org that could already be a **live customer** onboarded via another path (whenever its ABV claim is not `COMPLETED`). For Phase-1 the target org is net-new (BEP just created it), so this is unlikely, but add a guard (e.g. if the site is already fully onboarded + live, push `ONBOARDED` from existing artifacts instead of re-running) before relying on the resume in production.
- **Brandalf on `requiredWorkFailed` (spec §5.1 - DECIDED Phase-1: accept the interim gap).** The executor pushes `ONBOARDED` + `log.warn` + the `AbvOnboardingRequiredWorkFailed` EMF metric/alarm and does **not** inline-re-submit. Rationale: `ONBOARDED` already does not gate on DRS/prompt generation (simplification #3). **There is no reconciler that covers this today** - the prompt-suggestion reconciler (`llmo-onboarding.js:52`, `prompt-suggestion-schedules.js:40`) is **planned/not-yet-built** and **PAID-only** (line 1649), so it does **not** cover FREE_TRIAL ABV. `requiredWorkFailed` covers both a Brandalf submit failure and a trial one-shot prompt-suggestion failure (`llmo-onboarding.js:1651-1654`), so the metric carries a `Cause` dimension to route on-call. **LAUNCH PREREQUISITE:** since the **ops re-trigger off the alarm is the only Phase-1 recovery path**, the alarm **and its runbook ship with the feature** (not post-Phase-1). **Open questions:** (a) what does the ops re-trigger actually call? - re-sending the fact is a `202` no-op once the claim is `COMPLETED`, the reconciler is PAID-only, and the Slack `/llmo-onboard` flow re-runs the *whole* onboarding; name a **scoped Brandalf re-drive** or document the full-re-run side effects; (b) who owns the alarm (ABV vs LLMO/DRS on-call) and its threshold? **Post-Phase-1 follow-up:** a real Brandalf/FREE_TRIAL re-drive (or a correct inline re-submit - `triggerBrandalfOnboardingJob` with `drsClient = DrsClient.createFrom(context)`, gated on a **Brandalf-specific** condition, not the broad `requiredWorkFailed`).
- **Late completion (R9 agreed by ABV, 2026-09-28).** A valid post-deadline `ONBOARDED` is already accepted for the **delivery**, but with BEP's current `r9_agreed = false` (`app/limits.py`) the **subscription** stays `ONBOARD_UNCONFIRMED`. ABV agrees that a valid late `ONBOARDED` with required artifacts should transition the subscription to `ONBOARDED` **once every required delivery is confirmed** (BEP data-model R9); a late `FAILED`, `CONFLICT`, or missing artifacts do not qualify, nor does this override an earlier first completion. Dominique/BEP must enable R9, align the BEP fact contract's currently terminal `ONBOARD_UNCONFIRMED` wording, and verify a late completion + the proposed one-time sweep of previously completed-late deliveries; agreement alone does not turn the switch on. This is not a Tuesday blocker.
- **Env / secrets** (Vault `dx_mysticat/{env}/api-service`): the existing api-service IMS-stage service client for Tuesday (and a dedicated service-token client after the demo), `BEP_ONBOARDING_COMPLETE_URL`, `ABV_CLAIM_LEASE_MS` (`960000`), `ABV_EXECUTOR_TIMEOUT_MS` (`900000`). Set in dev and prod on 2026-09-30.
- **Claim storage (Task 1b).** The `abv_onboarding_claims` table + `acquire`/`finalize`/`invalidate` RPCs must be migrated in mysticat-data-service (EXECUTE to the service role only, not `postgrest_anon`); the `AbvOnboardingClaim` model needs a `spacecat-shared-data-access` release + an api-service dep bump before Task 3 can use it.
- **Same-`factId` retries vs BEP's first completion.** BEP re-sends the same fact on an intake `5xx` **before** a `202`; after `202`, only AWS or an explicit post-lease re-drive can rerun it. A local `FAILED` claim may be reacquired on retry with the same `factId`, but must **not** send BEP `FAILED` for a transient fault: BEP's first completion wins and a later different outcome receives `409`. Keep `ONBOARDED` for `requiredWorkFailed` per simplification #3.
- **BEP endpoint exists.** `/provisioning/onboarding-complete` is on brand-experience-provisioner main (`app/api/completion.py`, SITES-51996) and BEP Dev is reachable; unauthenticated POST currently gets `401`. Task 4/5 unit and IT cases continue to use `nock`; a real Dev round-trip requires the allowlisted api-service IMS-stage service client.
- **Background-run concurrency.** Runs share the api-service function's concurrency (and its async-invoke config). Fine at trial volumes; add an alarm on concurrent ABV runs if a burst of facts becomes plausible.
- **Caller-supplied quota (Task 1)** - land the `createEntitlement` param + per-env config once a tier-client release is cut (deferred hardening; the happy flow uses the default 200 meanwhile).
