# Runbook: LLMO-7369 Pending Semrush Provisioning (Slack `/onboard-llmo`)

**Covers:** PR #54 (`fix(llmo): hand off Semrush provisioning for Slack-onboarded
Serenity brands`), branch `LLMO-7369-slack-onboarding-pending-provisioning`.

**Last updated:** 2026-10-06 (pre-merge).

---

## What changed

Before this PR, Slack `/onboard-llmo` always created a brand with `status:
'active'` and reported unconditional success — even for a Serenity-active
organization, where provisioning the Semrush sub-workspace requires an IMS user
identity the `/slack/events` webhook does not have. The brand ended up `active`
with a `null` Semrush sub-workspace, silently unusable in Brand Visibility, with
no record anywhere that it needed a human follow-up.

This PR re-anchors onboarding on persisted, resumable state:

1. **`src/controllers/llmo/llmo-onboarding.js`** — `activateBrandAndGeneratePrompts`
   now checks `isSerenityActiveForOrgOrThrow` for **Slack** onboarding.
   For a Serenity-active org it persists a new or not-already-active brand as `status: 'pending'` instead
   of `'active'`, and returns two new signals on the result:
   `semrushProvisioningPending` and `brandId`. An **already-active** brand is
   never demoted — repair for pre-existing stuck brands is out of scope here (see
   the separate reconcile-script PR, #84). If the Serenity-flag read itself fails,
   the brand write is **skipped entirely** (`brandWriteSkipped`) rather than
   guessing — fail-closed, because writing `active` on an assumed-`false` read
   would silently reproduce the exact bug this ticket exists to fix.
   New Slack-created brands also receive `created_by: 'llmo-slack-onboarding'`
   using the existing column. This provenance survives later edits and Brandalf
   upserts and scopes the full-provisioning approval flow. Enrichment upserts
   cannot promote these pending drafts to active before approval.
   Non-Slack V2 callers retain their existing active-write behavior.

2. **`src/support/slack/actions/onboard-llmo-modal.js`** — the final Slack banner
   now has three states instead of two:
   - `:white_check_mark:` — fully onboarded (unchanged, non-Serenity path).
   - `:warning:` — required work failed (unchanged).
   - `:hourglass_flowing_sand:` **(new)** — Brandalf/DRS submitted, Semrush
     provisioning still required. Includes a **direct elmo-ui deep link**
     (`{LLMO_UI_BASE_URL}/org/{orgId}/brands-management?editBrandId={brandId}`)
     so a signed-in Serenity operator can finish provisioning themselves via the
     existing `POST /serenity/activate` path. No new backend route or credential
     is involved — this is the same deep-link contract elmo-ui already exposes
     (`project-elmo-ui`'s `brandsManagementQueryParams.ts`).
   - If `LLMO_UI_BASE_URL` is unset, the link is simply omitted (logged as a
     `log.warn`) — there is **no hardcoded production fallback**, so a
     misconfigured dev/stage deploy cannot silently point operators at
     production.

3. **`src/controllers/serenity.js`** (`POST /serenity/activate`, pending→active) —
   a Slack-created brand may opt into `completeOnboarding: true` with explicit
   markets/languages and the prompt-generation choice. After verifying creation
   provenance and authorization, the existing project-provisioning path ensures
   the sub-workspace, creates/publishes each selected market project, links the
   site, and writes `active` only when all projects and site linking succeed.
   The site link preserves the draft's existing primary site, not a replacement
   derived from the operator-supplied tracked URL.
   Incomplete provisioning returns 502 with per-market results and leaves the
   brand pending. Retrying reuses already-live slices. Ordinary pending-brand
   approval remains sub-workspace-only.

   a 403 from `ensureSubworkspace` during this call is now re-tagged with a new,
   distinct error code (`ERROR_CODES.SEMRUSH_WORKSPACE_ADMIN_REQUIRED` /
   `semrushWorkspaceAdminRequired`) instead of the generic upstream-auth 403. This
   call only runs after SpaceCat-side `authorize()` already passed. A 403 here
   is a Semrush-side denial; missing workspace-admin access is a possible cause,
   not a proven diagnosis. The response body stays redacted (no upstream message/body reaches
   the client) — only the `code` token is new. A 401 is unaffected (still the
   existing generic "bad/expired bearer token" classification).

4. **`src/index.js`** — no functional change; just a comment cleanup around the
   existing `anonymousEndpoints: ['POST /slack/events']` auth-wrapper
   declaration. (An earlier draft of this PR added a second anonymous route for
   this feature; it was removed before merge in favor of the direct elmo-ui link
   above — see [§ Design history](#design-history).)

Out of scope / deferred to follow-up PRs:
- **PR #84** — notify-only reconcile/backfill script that scans for brands
  already stuck `active` with no Semrush workspace (pre-dates this fix) and
  posts the same elmo-ui deep link to Slack. It does not auto-repair anything.
- Fully-automated Sites-Internal service-identity provisioning (would remove the
  need for a human to click the resume link at all) — explicitly deferred,
  requires a security-reviewed service account.

---

## Prerequisites before deploying

**Required env var:** `LLMO_UI_BASE_URL` — base URL of the standalone elmo-ui
(serenity-ui) app, e.g. `https://abv.adobe.com` in production. Documented in
`.env.example` and `README.md`.

- **Confirm this is actually set in the target Lambda environment (prod and
  stage) before/at deploy time.** If it is not, the feature degrades gracefully
  (Slack message omits the link, logs a warning) rather than failing — but
  operators onboarding a Serenity brand will see a message telling them
  provisioning is pending with no way to act on it from Slack. Check
  **CloudWatch/Coralogix for `onboard-llmo-modal: LLMO_UI_BASE_URL is not
  configured`** shortly after deploy as the signal this wasn't set.
- No database migration is required — `status: 'pending'` is an existing valid
  value on the `brands` table; this PR only changes which paths write it.
- No new feature flag gates this change itself (it reads the existing
  `LLMO/serenity` flag via `isSerenityActiveForOrgOrThrow`, same flag already
  live for other Serenity gating).

---

## Deploying

Deploy the API first, then `project-elmo-ui` PR #148
(`LLMO-7369-slack-provisioning-wizard`). The existing deep link is unchanged,
but full project provisioning requires both changes.

1. Merge PR #54 to `main`.
2. Let the API deploy complete, then deploy the linked UI PR.
3. Confirm `LLMO_UI_BASE_URL` is present in the deployed environment's config
   (see Prerequisites above) — this is the one deploy-time check specific to
   this change.

---

## Post-deploy verification

**Automated coverage** (ran pre-merge, re-run `npx mocha` locally if re-verifying
after deploy against a specific commit):
- `test/controllers/llmo/llmo-onboarding.test.js` — pending vs. active write
  paths, flag-read failure → `brandWriteSkipped`.
- `test/controllers/serenity.test.js` — `SEMRUSH_WORKSPACE_ADMIN_REQUIRED`
  reclassification, 401 untouched, scoped full provisioning, project/site-link
  failures and retries, prompt opt-out, input validation, and authorization.
- `test/support/brands-storage.test.js` — new-only Slack creation provenance and
  preservation of pending Slack drafts during enrichment upserts.
- `project-elmo-ui/tests/unit/slack-brand-onboarding.spec.ts` — completion scope,
  prompt choice, live-project and persisted-state checks, and visible retries.
- `test/it/postgres/serenity-slack-onboarding.test.js` — real PostgREST provenance,
  successful activation retaining the original site, partial failure/retry,
  non-Slack rejection, and validation before provisioning.
- `test/openapi-contract/serenity-api.test.js` — activation 502 and 403 response
  bodies checked against the OpenAPI schemas.
- `test/support/serenity/serenity-active.test.js` — `isSerenityActiveForOrgOrThrow`
  propagates read failures (does not swallow to `false`).
- `test/support/slack/actions/onboard-llmo-modal.test.js` — all three Slack
  banner states, link construction, missing-`LLMO_UI_BASE_URL` fallback.

**Manual smoke test** (requires a Serenity-active test org):
1. Run Slack `/onboard-llmo` for a net-new brand in a Serenity-active org.
2. Expect the `:hourglass_flowing_sand:` banner with a working elmo-ui link.
3. Click the link, sign in, and click Approve. Expect the existing wizard shell
   to collect markets/languages, then show a review and prompt-generation choice.
4. Submit approval. Confirm the brand transitions to `active` with a non-null
   Semrush sub-workspace and a live project for every selected market/language.
   Prompt generation may continue asynchronously; data collection is not immediate.
5. Separately, repeat `/onboard-llmo` for a **non-Serenity** org and confirm the
   unchanged `:white_check_mark:` immediate-success path still works
   (regression check — this path's code didn't change, but the branch condition
   around it did).
6. Force one project failure in a test environment. Confirm the brand remains
   pending, then retry the same brand and slices; previously live projects must
   not be duplicated.
7. Approve a non-Slack pending brand and confirm its existing sub-workspace-only
   behavior is unchanged.

Existing unmarked drafts receive ordinary workspace approval plus manual Markets
tab guidance, not an invitation to the Slack completion wizard. If Serenity is
disabled after a marked draft exists, its pending status is preserved; re-enable
the appropriate Serenity rollout before completing provisioning. This PR does not
schedule an age-based alert for abandoned drafts (the separate reconciler is
notify-only).

**What to watch in the first few days:**
- Rate of the new `:hourglass_flowing_sand:` banner vs. `:white_check_mark:` —
  should roughly track how many onboarding orgs are Serenity-active; a spike to
  100% pending suggests the flag read is failing (see `brandWriteSkipped` below)
  rather than correctly detecting Serenity status.
- Any `brandWriteSkipped: true` in onboarding results/logs — means the
  Serenity-flag read failed and the brand write was skipped outright (not even
  `pending`). This is intentionally fail-closed but means that onboarding
  attempt produced **no brand row at all**; the operator must re-run
  `/onboard-llmo` once PostgREST/flag reads recover. The reconcile script (PR
  #84) cannot find these — there's no row to find — so this is a Slack-log-only
  signal, not something the reconciler will ever surface.
- `semrushWorkspaceAdminRequired` error-code frequency on `POST
  /serenity/activate` — expected for operators who aren't Semrush
  workspace-admins; a sustained high rate could indicate a Semrush-side
  permissioning problem, not a code regression.

---

## Rollback

This is a pure application-code change (no migration, no new infra). Standard
revert-and-redeploy applies — see
[`release-caused-outage.md`](./release-caused-outage.md) if the rollback is
responding to a broad incident rather than a planned revert.

**Rollback order:** disable or roll back UI PR #148 before reverting the API.
The old backend does not honor `completeOnboarding`; leaving the new completion
wizard enabled against it could activate only a workspace while the UI reports
incomplete provisioning.

**Rollback impact:** reverting the API returns onboarding to the pre-PR behavior for
Serenity-active orgs — i.e. **brands will again be created `active` with no
Semrush workspace and Slack will again falsely report success** for that org
type. This was the original bug; a rollback un-fixes it, it does not newly break
anything else. Any brands already written `pending` by this code before a
rollback remain `pending` rows. Ordinary approval in the previous UI/API creates
only a workspace; it is not a replacement for the full completion flow. Restore
both changes before using that flow again.

No data cleanup is required on rollback.

---

## Design history

An earlier draft of this fix added a new anonymous, unauthenticated backend
route (`GET /v2/orgs/:id/brands/:id/resume`) that redirected to elmo-ui, with a
hand-rolled auth-bypass wrapper duplicated across `src/index.js` and
`src/support/access-control-util.js`. This was removed before merge after review
raised it as a disproportionate security surface for what the direct elmo-ui
deep link (`?editBrandId=`) already solves with zero new auth surface. If you
see references to a "resume route" in old comments/Jira history, they describe
that abandoned approach, not the shipped design.

---

## Related

- Jira: [LLMO-7369](https://jira.corp.adobe.com/browse/LLMO-7369)
- PR #54 (this fix): `LLMO-7369-slack-onboarding-pending-provisioning`
- `project-elmo-ui` PR #148 (completion wizard):
  `LLMO-7369-slack-provisioning-wizard`
- PR #84 (split out, notify-only reconcile/backfill script for brands stuck
  pre-this-fix): `LLMO-7369-reconcile-semrush-provisioning-script`
