# Organization workspace management

This API lists, creates and renames organization workspace descendants. Creation runs
in the existing Serenity background worker; the browser monitors it through GET.
It does not grant membership, provision entitlements, projects or brands, adopt
existing workspaces by title, or activate customers. The
[OpenAPI contract](openapi/serenity-api.yaml) defines the response schemas.

## Routes and authorization

All routes start at `/v2/orgs/:spaceCatId/serenity/workspaces`.

| Method | Suffix | Body | Result |
| --- | --- | --- | --- |
| GET | none | none | Current descendants and `suggestedTitle` |
| POST | none | `{operationId,title}` | `202` accepted operation |
| GET | `/operations/:operationId` | none | Current operation status |
| PATCH | `/:workspaceId` | `{title}` | Renamed descendant |

`llmo/can_view_workspace` requires personal customer IMS-org membership or verified
personal internal-admin access, plus a server-verified binding between the selected
organization and its workspace family. The list uses this permission; Manager is
not required. SitesInternal membership alone is not an administrator grant.

`llmo/can_edit_workspace` additionally requires the caller's current effective
`role/workspace/admin` or `role/workspace/owner` role. The typed User Manager
`GET /v1/workspaces/{id}/role` endpoint includes inherited parent admin/owner authority.
Creation and operation monitoring check the organization's parent workspace;
renaming checks the selected descendant. Read-only internal administrators cannot
create or rename regardless of their vendor role. A child-only administrator cannot create
under the root or edit a sibling. The worker rechecks parent authority before dispatch.

Every handler requires an authenticated personal JWT, a nonempty subject, LLMO
organization entitlement and an org-row boolean `serenity_v2: true`. Ordinary
customers must have matching tenant binding; verified full and read-only internal
administrators use the established organization-admission exception. This exception
does not bypass entitlement, rollout, workspace-family validation or vendor edit
authority. Manager, legacy LLMO administrator, S2S, delegated access and state-layer
brand grants cannot substitute for these checks. Direct workspace capability claims
do not bypass the organization or role requirements.
Brand flag overrides cannot enable the routes. The separate
`required-capabilities.js` internal-route inventory excludes these personal UI
routes from S2S consumer access; they remain FACS-governed LLMO product routes.
Read-only-admin middleware classifies the two GET routes separately as organization
reads. Its feature-flag gate remains in place; this classification does not add
either route to the S2S capability inventory.

The route map declares these capabilities directly. The shared FACS wrapper
delegates these routes without a modeled brand/site ReBAC resource to the controller;
the controller enforces workspace authority regardless of the FACS rollout state.
There is no permission alias, route-map rewriting or FACS exemption.

List responses include `permissions.canEdit` for the parent and each descendant.
Root administrators inherit edit authority on descendants; other callers' child
roles are resolved with at most four concurrent requests under the shared deadline.
Read-only internal administrators receive `canEdit: false` without vendor role
lookups for the list. Operation monitoring retains its vendor root admin/owner check,
and a ready-operation response remains non-editable for a read-only administrator.
Dependency outages return unavailable rather than an invented authorization result.
Rename and ready-operation responses also include the confirmed workspace permission.
The UI uses these server decisions and preserves read-only admin and view-as restrictions;
view-as never implies a workspace grant. API checks remain authoritative.

GET returns current Semrush titles without root metadata. `suggestedTitle` is the
organization name plus ` workspace`, used only to initialize an empty-tree creation
dialog. PATCH validates the complete current hierarchy before its title-only PUT.
Root, foreign and missing workspace IDs are rejected.

Titles are trimmed and contain 1-256 Unicode code points without control characters.
This is a local rule, not a claimed vendor limit. Unknown fields, including
caller-selected parent IDs, are rejected. Operation IDs are canonical UUIDv4
values. All responses, including middleware errors and status reads, are
`Cache-Control: private, no-store`.

Browser CORS preflights return bodyless `204` responses and preserve the platform's
CORS headers. These `OPTIONS` requests require neither a session nor a promise
token; the subsequent API request still enforces all authentication and authorization.

## Asynchronous creation

The client saves the operation ID and normalized title before its sole POST.
The API validates authorization and the promise credential, reserves the operation,
mints a separate typed Semrush promise credential for the worker and enqueues it.
The worker never receives the browser's cached promise credential. The acceptance
request does not call the vendor workspace-creation endpoint or wait for readiness.
The background worker uses a 60-second cancellation deadline across vendor
preflight and creation, including response-body parsing, so creation can outlive
Fastly's 15-second request window. Interactive calls retain the transport's
15-second default and their shorter controller cancellation budget. A worker
timeout remains an uncertain outcome and never authorizes another vendor POST.

Monitoring and recovery use **GET only**. POST replay with the same input never
enqueues another worker. A different normalized input conflicts. Status reauthorizes
the current user and organization; it cannot create, enqueue or adopt a workspace.

| State | Meaning |
| --- | --- |
| pending | Reserved, executing, or known workspace not yet ready |
| unknown | Dispatch is recorded but no vendor ID is durably correlated |
| ready | Vendor `created` and a validated descendant of the current organization root |
| failed | Pre-dispatch terminal failure or vendor `creation_failed` |

A status-read outage is a dependency error, not proof creation failed. Generic
worker completion is not proof of workspace readiness. Known readiness reads use
the current tree title; a changed root fails closed. The transport's status/tree
reads share a cancellation budget rather than allocating the full frontend
request budget to each nested request.

The browser bounds automatic polling while retaining the operation and creation
lock. **Check status** resumes GET monitoring. Reload and organization/account
changes do not authorize another POST. Browser request deadlines cover token
preparation, fetch, body parsing and validation. Late token preparation must
recheck cancellation and authorization before fetching.

## Two existing AsyncJob records, no S3

The feature uses the existing `async_jobs` table, existing lease-aware Serenity
worker and `SERENITY_MARKET_JOBS_QUEUE_URL`. It adds no tables, columns, queues,
services, configuration flags or S3 persistence.

The permanent receipt uses the caller's operation ID, `expiresAt: null`,
organization ID, normalized-input fingerprint, generated worker ID and operation
type. It contains no promise credentials and is never enqueued. The ordinary
worker row carries the title, operation reference and typed worker credential,
with the existing seven-day expiry eligibility. Eligibility is not a guarantee
that cleanup is enabled or deletion occurs exactly seven days later.

Only the acknowledged receipt-insert owner may enqueue the reserved worker ID.
A duplicate or lost insert acknowledgement cannot grant enqueue ownership.

Before its sole non-retrying vendor create, the worker verifies the receipt type,
organization, input fingerprint and worker binding, then resolves the parent and
checks the caller's current admin/owner role. An atomic update requires
`IN_PROGRESS` and SQL `result IS NULL`, storing a
fresh delivery nonce and parent. **Only acknowledged one-row success authorizes
the vendor POST.** A lost acknowledgement must not be reconciled into ownership.
The marker is irreversible, and vendor correlation is saved only against its nonce.

Pre-dispatch failure updates use the same bindings and require `result IS NULL`.
Failure and dispatch therefore exclude one another. Terminal credential exchange,
enqueue and handler failures cannot erase or reopen a dispatched operation.
Transient exchange failures retain it for ordinary worker redelivery.

Generic worker rollback/finalization touches only the separate worker row.
Worker deletion, expiration or an expired lease cannot release the permanent
receipt. A marker without correlation can remain unconfirmed; support investigation
may be required. Do not delete the receipt, adopt by title or use a new operation
ID as an uncertain-outcome retry.

Controller diagnostics contain sanitized action/stage, request and validated
correlation IDs, allowlisted error type and numeric status. Browser diagnostics
use the existing DEBUG-only console logger, not production telemetry. Neither
logs titles, credentials, raw errors or vendor bodies.

## Focused validation

```bash
npm run test:files -- test/controllers/serenity-workspaces.test.js test/support/serenity/workspace-management.test.js test/support/org-capability-gate.test.js test/routes/facs-capabilities.test.js test/routes/facs-write-gates.test.js
npx mocha --require test/it/postgres/harness.js --timeout 60000 \
  test/it/postgres/workspace-management.test.js test/it/postgres/serenity.test.js \
  --grep 'Workspace management HTTP|Serenity workspace management'
```

In-memory tests establish protocol and authorization behavior, not actual database
atomicity or live vendor readiness. The PostgreSQL harness uses the repository's
native RustFS configuration. Actual database concurrency/acknowledgement probes,
an HTTP acceptance request while vendor creation exceeds the frontend timeout,
and focused browser execution are separate runtime validation requirements.
