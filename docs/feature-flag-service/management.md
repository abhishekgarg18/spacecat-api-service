# Management HTTP — LLMO-9629

This describes the **detached management surface**. Central HTTP mounting and
activation belong to LLMO-9647; releasing code components does not activate it.
It implements definition/catalog, retained-prefix, static group/member,
assignment-inventory, immutable-group-ID history and flag history operations.
The approved immutable-ID route retains deleted-generation history separately
from current-name history. There are no alternate query selectors or aliases.

The route factory is `src/feature-flag-service/routes/management.js`.
Construct the five domain controller factories with trusted dependencies:
`{storage, authenticate, authorizeManagement, resolveTargetResources}`. Reuse
9627 identity/management/resource adapters and the existing 9628 restricted
writer adapter; do not supply a request-selected principal, SQL client or grant.
An optional trusted `getDeadline(context)` may shorten the 5-second budget.
Dependencies are explicit and fail closed. LLMO-9647 owns root middleware,
route/capability/FACS/edge no-store wiring and deployment bindings.

The 24 operations on 15 path templates are enumerated by the detached
`docs/openapi/feature-flag-management.yaml`, referencing published v1 path-items.
Name-addressed operations use `/feature-flags/flag/{name}`; names such as `groups`,
`evaluate` and `__proto__` remain ordinary case-sensitive data. No legacy
handler, active OpenAPI aggregate or frozen JSON/RPC DTO is modified.

## Conditions and trusted audit

Creation requires only `If-None-Match: *`. Definition/group edits/deletes,
prefix active-set and policy commands require their own strong `If-Match`.
Member PUT accepts exactly one create-only or matching condition; member DELETE
requires a match, including unset tombstones. Both/malformed/weak/list/forbidden
conditions are 400, missing conditions 428, stale conditions 412. There is no
force write or automatic mutation retry.

Every mutator requires `X-Change-Reason`; actor is derived from the verified
principal and request identity from the server invocation, not caller JSON.
PostgreSQL owns server times, atomic conditional checks, versions, receipts and
append-only audit. For example, an authorized definition update supplies:

```http
PATCH /feature-flags/flag/llmo.example
If-Match: "ff1.<opaque-definition-etag>"
X-Change-Reason: Pause the approved feature
Content-Type: application/json

{"disabled":true}
```

Disabling and enabling require their distinct management actions. Mixing other
fields additionally requires `definition.edit` before the protected parent read.
Definition IDs/names/types/prefix bindings are immutable. Five scalar types,
typed non-null defaults/disabled outputs, safe integers, Unicode and literal
string values use the frozen strict validators. No-op responses retain original
ETags/times/versions and do not synthesize history.

Create-only definition imports use the published `{definition,migration}`
envelope and `import.definition`, not general edit/kill authority. Initial 201
and exact receipt-resume 200 return `{definition,receipt}`, an ETag and matching
`X-FF-Receipt`. Collisions remain explicit; managed target imports belong to 9630.
Legacy source timestamps/actors do not become concurrency or API authority.

Responses come directly from validated mutation acknowledgments, not a
postcommit reread. Pre-write auth/resource/read waits are deadline-bounded;
late auth completion cannot launch a write. Once sent, the adapter's write
acknowledgment/error is awaited rather than raced/discarded. A lost or invalid
response does not prove rollback or justify replay. No new HTTP recovery fields
or fabricated commit/success/value are added.

## Prefixes, groups and inventories

`PUT /feature-flags/prefixes` consumes the **released global conditional**
`{"activePrefixes":["llmo."]}` wire. SQL applies retained-row differences:
retirement never deletes retained defaults or rebinds existing definitions.
There is no JS read/modify/write registry reconstruction or new per-prefix
protocol. Prefix policy PATCH remains independent of evaluation revisions.
Impact resolves an exact retained literal prefix pagewise through the existing
reader under the same deadline, then obtains one native impact page. The
released reader has no keyed prefix selector; this lookup is not a single
transaction or unbounded in-memory registry.

Groups use immutable IDs, strict metadata edits, and individual normalized
organization or exact organization/brand member commands. Management
authorization precedes resource lookup; group kind and current explicit pair
are checked without owner remapping, site inference or brandId removal.
Native SQL remains the commit-time FK/reference/lifecycle/race authority.
Disabled but undeleted definitions still prevent referenced-group deletion.

Inventories return native management DTOs, not evaluated decisions: managed
versus customer, set versus unset, retained policy/choice metadata and original
timestamps remain distinguishable. Fleet pages do not hydrate each assignment
with extra definition requests. A named inventory resolves its generation once.
JSON `value=false` differs from `value="false"`; no second JSON decode. Wide Time
cutoff text is forwarded unchanged, with native cutoff semantics; no Date
rounding or narrower validator. Stale candidates are advisory, never deleted.

All pages default to 50, maximum 200. Public cursors bind operation, verified
principal/environment, original decoded filters and page limit around the native
cursor; each continuation reauthorizes. These reversible opaque cursors are not
credentials, signatures, historical snapshots or frozen exports. Each writer
SQL page is its own current coherent snapshot; separate calls/pages do not share
a transaction. Invalid cursors return 400, not a restarted list. No full-log
timeline fetch or eventual-index claim is made.

Group history reads the existing protected `listHistory` with immutable groupId,
server-side actor/time/page filters, and `management.history` authority. It does
not require a live group, manufacture no-op/rejected/rollback events or record
usage.

`GET /feature-flags/id/{flagId}/history` validates and normalizes the UUID, then
requires existing all-name `management.history` authority before one protected
history RPC with `filters.flagId`. It performs no live definition lookup.
Deleted IDs remain readable; an unknown flag ID returns the native empty page,
not an inferred existence claim. A group ID is never substituted for a flag ID.
`GET /feature-flags/flag/{name}/history` first resolves the current definition
under the same authority and reads that immutable generation's history. A
deleted/missing current name returns404; recreation selects its new lineage,
never the old ID. Name resolution and history are two separate SQL snapshots,
not a transaction or a promise of latest state at response delivery.
Continuation cursors bind the selected generation: deletion/recreation cannot
silently turn an old cursor into another generation's history.

Both flag routes retain server-side actor/Time/page filters and original
timestamp text, verify returned flag-root identity, and expose the existing
`HistoryPage`/error shapes with no-store. They do not fetch the whole timeline,
add audit/usage records, or derive authority from flag values or name enumeration.

All owned operations return `Cache-Control:no-store`, including errors. Errors
use registered fixed codes without raw SQL/transport/actor/value logs. Ordinary
evaluation/discovery credentials have no management access; narrow service
grants require the exact action/names and current ACTIVE Consumer. Global
catalog/group/prefix/fleet operations require explicitly approved all-name
authority for services. No identity provisioning or default grant is introduced.
**No management operation invokes evaluation or usage recording.**

## Validation boundary

Unit/contract tests exercise the real controller, sealed synthetic ES256
identity/management/resource logic and strict DTOs, with injected storage I/O.
They do **not** prove SQL commit/audit/FK/concurrency behavior. A selected real
controller→adapter→PostgREST→SQL run needs separate bounded resource admission;
none is allocated by this implementation. Existing MDS native witnesses remain
separately attributed. Activated middleware/CDN behavior belongs to 9647.
Focused affected-domain local tests, lint/docs/types/hooks and independent local
review precede publication; actual current-head full CI is the merge gate, not
a new whole-repository local run.
