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
`error` / `outcome=failure`. The fixed wrapped-cause `errorCategory` is
`postgrest_failure`, `incomplete_binding` or `unknown`. An allowlisted `causeName`
(`Error`, `TypeError`, `ReferenceError`, `RangeError`, `SyntaxError`, else `unknown`)
must be interpreted with `errorCategory`: the pair `errorCategory=unknown` plus
`causeName` identifies an unclassified read/mapping failure for triage, including
possible defects. `causeName=Error` alone does not distinguish a defect from a
marked provider failure. Unknown custom names remain `unknown`; this admission
path does not configure a query abort signal or a timeout-name contract.
Neither field contains raw provider text/codes, stacks or invariant messages.
Rejection logs intentionally omit brand IDs: some failures occur before identity
validation, and site ID plus reason is the current support correlation contract.
If validated-brand correlation becomes necessary, add only an independently
server-validated UUID under explicit logging review; never echo request IDs.

A failed Slack error reply uses the separate `audit_orchestration_slack_reply`
event, `outcome=failure`, `reason=slack_reply_failed`, and an allowlisted category.
Allowlisted platform `data.error` wins, then allowlisted SDK `code`, then `unknown`.
Admission and queue error replies use the same rule without outer-handler retries.
Delivery errors do not create a second admission or dispatch outcome.

The validated target is authoritative. Supported payloads copy its UUID into
`auditContext.brandId`, `auditContext.messageData.brandId`, and serialized
`data.brandId`; caller data cannot override it. Server Slack channel/thread wins
over caller context for all audit types, and offsite origin is stamped last.
The wire copies are not competing override channels: a UUID-aware worker must
require every provided UUID to agree and revalidate that target.
This fallback does not approve precedence between wire fields. The
[merged worker resolver](https://github.com/Adobe-AEM-Sites/spacecat-audit-worker/blob/e3eca8198df972f7eb972012c444f8f01b4c8612/src/utils/brand-resolver.js#L40-L54)
normalizes all supplied hints and rejects conflicts before target resolution.
The validated brand row is authoritative, not an envelope winner. Any later move
to a single wire carrier belongs to the worker contract in LLMO-8337.

## Follow-up ownership and cutover

[LLMO-8403](https://jira.corp.adobe.com/browse/LLMO-8403) owns the API guard-removal
change and wiring/trimming staged primary/classic policies.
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
contracts locally. These paths, other offsite analyses, Claims enrichment,
classic execution and profile/bulk/all commands are not completed by this slice.
Genuinely site-only audits remain site-only.

Generic add-repo/add-site, onboarding profiles and ALL currently exclude brand
presence. Inclusion requires validated targets and explicit failure/partial-success
handling, not swallowing the publisher guard to continue a successful-looking run.
