# LLMO-8403: manual brand-target admission

Scope and acceptance: [LLMO-8403](https://jira.corp.adobe.com/browse/LLMO-8403?focusedCommentId=58755866),
under LLMO-8295 / LLMO-8243. This is an API compatibility fallback, not shared-brand
execution support, sharing enablement or authorization to deploy.

## Command and admission contract

Use `run audit https://example.com audit:offsite-brand-presence brandId:<UUID>`.
The positional form accepts compact JSON with ASCII quotes and no spaces:
`run audit https://example.com offsite-brand-presence {"brandId":"<UUID>"}`.
The keyword parser is shared by all audit types: keys start with an ASCII letter
and continue with word characters or hyphens. Digit-prefixed or dotted keys are
positional arguments, not keywords. This also keeps compact JSON positional.

The selected brand must be active, in the site's organization, and own its primary
site or a product-visible offsite link. Membership reads only site links and brand
URLs, using the same visibility rule as the full brand response: backend-only
Serenity mirrors are excluded unless an accepted brand URL names that domain.
Site enrollment, disabled handlers and Slack authentication remain separate gates.

The legacy-worker compatibility guard permits dispatch only for a unique active
primary matching the validated UUID. Omitted UUIDs retain that supported implicit
behavior. Unbound, linked-only and inactive-only primaries cannot execute implicitly.
Pending/null-status primary siblings count as sharing; deleted siblings do not.
Active-only execution is intentional: even a sole null-status primary is rejected,
rather than preserving the historical implicit execution of an unconfirmed target.
Shared sites require an explicit UUID, but even a valid shared or linked selection
then returns `brand_target_consumer_unsupported` without queueing.

### Claims enrichment

Use `enrich-brand-claims https://example.com [brandId:UUID]`, supplying the actual
UUID instead of the placeholder. Omit the brackets when providing the optional
argument. A URL alone retains supported unique-active-primary inference.
While the legacy guard remains, `brandId:` asserts which brand must be that unique
active primary; it cannot select a shared or non-primary brand.
The option name is exactly `brandId:` and is case-sensitive: `BrandId:` and
`brandID:` are rejected with usage. UUID letters may be uppercase and resolve to
the canonical lowercase brand UUID.
Unknown, duplicate or trailing arguments are rejected rather than ignored;
Slack-formatted URL labels can contain spaces.
A literal `>` terminates that URL token; leftover label text is rejected as
trailing input (fail-closed).

A URL-resolvable site with no active primary brand row is intentionally rejected
before queueing, even if it has cached or historical Claims data. Existing Claims
do not establish current brand identity, organization or primary ownership. There
is no brandless/site-only enrichment fallback; an operator must establish the
legitimate active primary binding through the approved brand-management workflow
before retrying, not infer a target from cached Claims.

The publisher in `src/support/brand-claims-enrichment.js` uses the same
legacy-consumer admission guard, with `primary`
membership rather than offsite-link membership. Only an active, same-organization
brand whose primary site is the requested site can be selected. Shared targets
remain rejected even with an explicit UUID; linked-only Claims targets are not
admitted. Binding/lifecycle changes between resolution and the final admission
read fail closed before queueing.

The message retains `type: 'brand-claims'`, canonical `siteId`, top-level
`mode: 'enrich'` and the server Slack channel/thread. Its only brand carrier is
the validated `auditContext.brandId`. The
[inspected Claims handler](https://github.com/Adobe-AEM-Sites/spacecat-audit-worker/blob/e3eca8198df972f7eb972012c444f8f01b4c8612/src/brand-claims/handler.js#L171-L185)
extracts the brand hint, resolves it with `primaryOnly: true`, and suppresses
dispatch if no active brand is resolved. The worker derives organization from the
canonical Site and revalidates primary ownership; no client-supplied organization
is trusted.
This preserves the intentional explicit-enrichment bypass of
`brand_claims_enabled`; it does not enable weekly or full-recompute Claims runs.
The Slack "Triggering" reply acknowledges queue acceptance, not completed enrichment.
Deployed worker and Mystique result/writeback isolation remain unproven.
At the LLMO-8352 deployed-proof gate, record the actual deployed worker revision
and re-verify the brand carrier, primary-only resolution and no-brand dispatch
suppression at that revision. Refresh the pinned source evidence before accepting
the isolated queue-to-worker and Mystique writeback proof; the historical citation
above is not evidence of the current deployed revision.

Worker explicit-target support merged in
[spacecat-audit-worker#42](https://github.com/Adobe-AEM-Sites/spacecat-audit-worker/pull/42)
on 2026-10-14. That source merge is not deployed queue-to-worker compatibility proof;
the fallback remains until the separately authorized LLMO-8352 runtime gate passes.

The exact binding count is admission evidence, not complete row enumeration.
A count of at least two remains rejection-only evidence even with no returned rows;
it never supplies a brand. Only a count of one with exactly one returned row can
supply a target. Future consumers needing enumeration or selection must establish
their own complete-row contract rather than reuse the rejection-only result.
Implicit admission deliberately rereads the binding immediately before publishing
using the same checked client, catching intervening sharing/lifecycle changes.
It is still a point-in-time check, not a lock through worker execution.

## Errors, logging and transport

Invalid, inactive, cross-org and nonmember targets receive the standard Slack error
reply without queue writes. Lookup failures return
`Brand target validation is unavailable. Retry the request.`; a missing storage
client returns `Brand storage is unavailable. Retry the request.` Both retain
`brand_target_lookup_unavailable` and fixed retryable behavior, including unexpected
read/mapping defects; no provider text is exposed.
An `unknown` diagnostic category does not prove a terminal defect: unclassified
transport failures may also be transient. Keep the fixed retryable contract until
the failure mechanism supports a reliable distinction.

Terminal rejection logs use `warn` / `outcome=skip`; lookup failures use
`error` / `outcome=failure`. Claims admission logs carry the fixed error reason
and `retryable` status with the validated lowercase `siteId` (or `unknown` when
unresolved/invalid), without raw provider text. Both Claims and `run audit` use
the same fixed wrapped-cause `errorCategory` for retryable lookups:
`postgrest_failure`, `incomplete_binding` or `unknown`. An allowlisted `causeName`
(`Error`, `TypeError`, `ReferenceError`, `RangeError`, `SyntaxError`, else `unknown`)
must be interpreted with `errorCategory`: the pair `errorCategory=unknown` plus
`causeName` identifies an unclassified read/mapping failure for triage, including
possible defects. `causeName=Error` alone does not distinguish a defect from a
marked provider failure. Unknown custom names remain `unknown`; this admission
path does not configure a query abort signal or a timeout-name contract.
Neither field contains raw provider text/codes, stacks or invariant messages.
Non-target Claims failures use a fixed Slack reply:
`Claims enrichment could not be confirmed. Check service logs before retrying.`
Their structured logs include `outcome=failure`, safe `siteId`, and the fixed
reason `site_lookup_failed`, `sqs_send_failed` or `command_failed` for the failing
stage, without raw provider objects/messages. A transport error does not prove
the queue rejected the message; confirm acceptance before retrying.
Rejection logs intentionally omit brand IDs: some failures occur before identity
validation. Offsite logs use site ID plus reason as the support correlation contract.
Claims success logs include the publisher's server-validated canonical `brandId`
only after queue acceptance; they never echo the requested brand argument.
Rejection logs remain brand-free. These success logs are not a durable bypass
audit trail and do not prove worker completion or writeback.
If the Slack "Triggering" reply fails after acceptance, the command logs a separate
`event=audit_orchestration_slack_reply outcome=failure` with canonical `siteId` and
`reason=slack_reply_failed errorCategory=<safe-category>`. It does not retry
Slack, send a generic error reply or resend the queue message. These delivery logs
contain no raw Slack error text. The accepted queue outcome remains
`outcome=success`; a missing acknowledgement
does not mean the job failed. This command does not deduplicate a new operator request.
Claims error replies are also attempted once: a failed rejection or queue-error reply
is contained and logged as a separate delivery failure without replacing the original
outcome. Delivery logs use `siteId=unknown` before site resolution or when the
server-resolved site ID is not a valid UUID.

Before retrying, select the intended environment's AWS account and the
`/aws/lambda/spacecat-services--api-service` log group in CloudWatch Logs Insights.
Use a bounded window covering the original request (for example, the last
30 minutes; expand it if the request was earlier), and replace `<SITE_UUID>` with
the lowercase canonical site UUID from the site record. For an implicit URL-only
request, no brand UUID is required: inspect the matching success records for the
publisher's validated `brandId`.

```text
fields @timestamp, @message, @logStream
| filter @message like /enrich-brand-claims: outcome=success/
| filter @message like /siteId=<SITE_UUID> /
| sort @timestamp desc
| limit 100
```

If the validated brand is already known, insert this optional filter **before**
`sort` and `limit`:

```text
| filter @message like /brandId=<BRAND_UUID>/
```

Use lowercase UUIDs in both filters: Logs Insights `like` is case-sensitive, while
the logs use canonical lowercase UUIDs even if the command argument was uppercase.
Do not require this brand filter when an implicit request's acknowledgement failed.

A matching record proves queue acceptance, not worker completion or writeback;
do not retry merely because Slack delivery failed. No matching record is
inconclusive: allow for ingestion delay, check the account/window/filters and
confirm the deployed API revision emits this structured format. Logs are not a
durable idempotency ledger. If acceptance remains uncertain, have on-call
confirm the original run before issuing another request.

Claims acknowledgement/error-reply failures and offsite error-reply failures share
the `audit_orchestration_slack_reply` event, `outcome=failure`,
`reason=slack_reply_failed`, and the same allowlisted `errorCategory` mapping.
Allowlisted platform `data.error` wins, then allowlisted SDK `code`, then `unknown`.
Unreadable diagnostic getters/proxies also produce `unknown`; classification
must not throw out of the delivery-failure handler.
Admission and queue error replies use the same rule without outer-handler retries.
Delivery errors do not create a second admission or dispatch outcome.

The validated target is authoritative. Supported offsite audit payloads copy its UUID into
`auditContext.brandId`, `auditContext.messageData.brandId`, and serialized
`data.brandId`; caller data cannot override it. Server Slack channel/thread wins
over caller context for all audit types, and offsite origin is stamped last.
The wire copies are not competing override channels: a UUID-aware worker must
require every provided UUID to agree and revalidate that target.
This fallback does not approve precedence between wire fields. The
[merged worker resolver](https://github.com/Adobe-AEM-Sites/spacecat-audit-worker/blob/e3eca8198df972f7eb972012c444f8f01b4c8612/src/utils/brand-resolver.js#L40-L54)
normalizes all supplied hints and rejects conflicts before target resolution.
The validated brand row is authoritative, not an envelope winner. Any later move
of offsite audits to a single wire carrier belongs to the worker contract in LLMO-8337.

## Follow-up ownership and cutover

[LLMO-8403](https://jira.corp.adobe.com/browse/LLMO-8403) owns API guard-removal
changes and wiring/trimming remaining staged policies. Claims now wires primary
admission only behind the same restrictive consumer guard; classic remains staged.
[LLMO-8337](https://jira.corp.adobe.com/browse/LLMO-8337), under LLMO-8297, owns worker
admission; [LLMO-8352](https://jira.corp.adobe.com/browse/LLMO-8352) owns coordinated
deployed proof and exposure. Cleanup is tracked by API-owner task
[LLMO-8439](https://jira.corp.adobe.com/browse/LLMO-8439), related to LLMO-8403,
and must be dispositioned before LLMO-8403 closes. At the next consumer-cutover
planning checkpoint,
the API owner must explicitly wire or trim the staged branches. If that work
slips or is out of scope, trim them in a reviewed API change rather than retain
unwired policy indefinitely. Retaining tested branches here is not approval to
change classic policy: named API/DRS/worker agreement is still required.

Keep sharing disabled. First align API/worker owners, deploy and prove the
UUID-aware worker with a separately authorized isolated queue-to-worker probe,
then review an API code change removing the restriction. A PR/source snapshot
does not establish deployed compatibility; there is no flag/config bypass.
Sharing exposure needs separate authorization. Restore the restrictive API guard
before any worker downgrade. None of this cutover is enabled by the fallback.
A per-type admission-policy map remains deferred until additional supported types
actually need different consumer policies.

Before removing the Claims guard, the LLMO-8403 cutover checklist is:

- Record the policy choice and both explicit signoffs in an LLMO-8403 comment:
  API owner Alicia Adriani (LLMO-8403) and worker owner Andrei Enascut (LLMO-8337)
  must agree on reusing `resolveBrandExecutionTarget` with `operation: 'primary'`
  versus a separate Claims policy. Link the decision to LLMO-8337, the reviewed
  guard-removal PR/design decision and the LLMO-8352 evidence. These assignees were
  verified on 2026-10-15; reconfirm the responsible owners at cutover. The choice
  and signoffs remain unresolved, not approved by this checklist.
- Add the agreed shared-primary admission, rejection and target-isolation tests
  in the reviewed guard-removal change.
- Record each audit type's authoritative brand carrier and required compatibility
  copies in the LLMO-8337 worker contract, linked from the LLMO-8403 decision.
  API/worker owners must agree on conflict handling, affected consumer revisions,
  migration timing and backout, with LLMO-8352 deployed proof before removing or
  adding wire fields. Today Claims uses only `auditContext.brandId`; offsite
  requires all three copies to agree. This checklist does not choose a future
  single-carrier migration or authorize changing either current envelope.
- Attach the matching-revision LLMO-8352 deployed worker/writeback proof before
  separately authorizing sharing exposure; retain the restrictive-guard backout.

## Other entry points

The resolver is an API-level operation-aware primitive, not a Slack-local validator
or a library for other services. Future brand-dependent HTTP, ephemeral and
API-owned scheduled admission must reuse it under LLMO-8295, retaining their own
authorization and validated-tuple publishing. The API owner (currently Alicia
Adriani, assigned to LLMO-8295) owns that reuse; API prompt-schedule reconciliation
is specifically tracked by
[LLMO-8405](https://jira.corp.adobe.com/browse/LLMO-8405), with the same assignee.
These assignments were verified on 2026-10-15, not a transfer of other services'
scheduling ownership. Other services enforce equivalent
contracts locally. These paths, other offsite analyses, shared Claims enrichment,
classic execution and profile/bulk/all commands are not completed by this slice.
Genuinely site-only audits remain site-only.

Generic add-repo/add-site, onboarding profiles and ALL currently exclude brand
presence. Inclusion requires validated targets and explicit failure/partial-success
handling, not swallowing the publisher guard to continue a successful-looking run.
