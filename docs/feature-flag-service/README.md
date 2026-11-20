# Feature flag service: v1 implementation contracts

**Contract-only, not deployed.** LLMO-9621 implements the API-service-owned
artifacts of the approved 2026-11-13 design, not an evaluator, storage migration,
provider, production configuration, or caller cutover. The standalone
[OpenAPI](../openapi/feature-flag-service.yaml) is deliberately **not** referenced
by the active `docs/openapi/api.yaml`. Existing routes are unchanged.

Normative architecture: [PR 249 at the approved commit](https://github.com/Adobe-AEM-Sites/mysticat-architecture/pull/249/commits/696d01ea17ea3fc998acbf01164772b33a50cd27).
This directory supplies concrete API implementation encodings against that design.
It does not grant authority or replace its cross-service lifecycle requirements.
Section-14 references are guidance, not hidden runtime dependencies.

## Files and consumers

| Artifact | Consumer |
| --- | --- |
| `contracts/v1/schemas.json` | Draft 2020-12 JSON Schema `$defs`: HTTP, scalar/context, definition, policy, group/member, slot, revision, audit, import DTOs |
| `contracts/v1/rpc.json` | Draft 2020-12 request/response DTOs for the MDS-owned function families |
| `contracts/v1/rpc-families.json` | Exact function/DTO/writer-route map, not executable SQL |
| `contracts/v1/http-errors.json` | Request-level code-to-HTTP-status register |
| `contracts/v1/deployment-inputs.json` | All 13 section-13 inputs: baseline, owner, evidence and fail-closed gate; concrete engineering budgets |
| `contracts/v1/text-domains.json` | Machine-readable Nov16 NUL rules and exact freeform schema locations for coordinated unreleased-v1 consumers |
| `../../test/fixtures/feature-flag-service/v1/schema-cases.json` | Positive/negative examples with `{document,schema,valid}` and exactly one of `value` or `rawJson`; both JS and Python can use a standard JSON Schema validator |
| `../../test/fixtures/feature-flag-service/v1/evaluation.json` | Shared Python/JS full result, validator, mixed batch, replacement and negative-group-change examples |
| `../../test/fixtures/feature-flag-service/v1/semantics.json` | Portable precedence, conditional, prefix, concurrency, authorization, lifecycle and legacy acceptance vectors |

Schema `$id` values use `contracts.example.invalid` as **offline identifiers**.
Register both documents by `$id`; resolve their references locally. No download,
real organization, credential, targeting export or production value is required.
`contractVersion: "1"` versions fixture/RPC envelopes; do not add it to the
approved public evaluate payload. Breaking DTO changes require a new versioned
directory, coordinated pinned clients, and explicit migration; do not rewrite v1
under released consumers.

For a `rawJson` fixture, decode that string as the input JSON document before
validation. It preserves valid JSON number tokens such as `1e309` and `-1e309`;
never serialize their parsed JavaScript infinities back into JSON, which would
silently test null instead. Python can decode with `parse_float=Decimal` to
exercise the portable shared double bounds without parser overflow. The fixture
envelope itself contains only ordinary finite JSON values.

## Public HTTP and typed evaluation

The standalone OpenAPI covers the `/feature-flags` family, plus bounded
prefix-impact inspection. Catalogue GET/POST remain `/feature-flags`.
Definition GET/PATCH/DELETE use exactly `/feature-flags/flag/{name}`; scopes,
current-name history and every per-flag org/brand assignment subroute share that same
`/feature-flags/flag/{name}/...` base. Static operations (`evaluate`, `preview`,
`prefixes`, `groups`, fleet `assignments`) keep their existing paths.
There are no `/feature-flags/{name}` compatibility aliases. Previously delivered
code components have been released separately; this new HTTP surface is not
mounted or activated. The fixed `/flag/` segment separates definition names from
operation paths, without depending on static-before-name dispatch.

The approved initial-phase management extension adds
`GET /feature-flags/id/{flagId}/history` for an immutable flag generation,
including deleted generations. Name history always selects the current
generation; it is not a retained-ID alias. Both use existing management
authorization, history pagination/filter DTOs and no-store; no activation
or ordinary consumer authority is implied.

The user-approved route, identifier and same-write snapshot decisions are
recorded in canonical architecture [PR 261](https://github.com/Adobe-AEM-Sites/mysticat-architecture/pull/261)
at pinned commit `ef6b6cbb`. Publication records the approved decisions; it is
not proof of runtime readiness or deployment. These component artifacts do not
enable the service: runtime validation and activation gates remain fail-closed.

Names are complete, case-sensitive immutable identifiers. They contain only
letters, digits, dots, underscores and hyphens. No operation words are reserved:
`evaluate`, `preview`, `prefixes`, `groups`, `assignments`, `flag`, `Groups` and
`aso.groups` are valid names. For example, a definition named `groups` lives at
`/feature-flags/flag/groups`, separate from `/feature-flags/groups`.
Both names and prefixes reject identifiers consisting entirely of dots,
including `.` and `..`, because URL normalization can change their meaning.
Dots within other identifiers remain valid. Static operation words are also
valid prefixes under `/feature-flags/prefixes/{prefix}`.

The server binds the **longest active** registered literal prefix with a nonempty
remainder in the creation transaction. Existing bindings never change when a
longer prefix is added. Prefix retirement retains its record and defaults;
clearing defaults is a separate conditional policy edit. Prefix strings do not
infer product, scope, authority or evaluation environment.

`boolean`, `int`, `uint`, `double`, `string` are the only types. Integers are
mathematical JSON integers within ±9,007,199,254,740,991 (`uint` starts at zero);
doubles must be finite IEEE-754 values. Empty string is valid. No coercion,
null/object/array outputs or implicit JSON parsing of strings. Type validation
applies to defaults, disabled values, rule outputs and managed assignments.
Definition edits/managed writes must additionally validate against the *current
immutable parent type*: a partial edit cannot prove that relationship by itself.
Null is allowed only at explicitly nullable **metadata** positions (for example
clearing self-service/override/default policy, unknown usage time, terminal cursor).

The approved 2026-11-16 amendment rejects **actual U+0000** in decoded
PostgreSQL-bound freeform text: scalar strings (defaults, disabled/rule outputs,
assignments and filters), context labels, metadata, actors and reasons.
`PostgresText` is also reused by freeform wire/header/query text for consistency.
Validate after JSON decoding, exactly once; do not strip, replace, base64-encode
or introduce another codec. The literal six characters `\u0000` remain valid,
as do empty strings where the existing domain permits them, ordinary Unicode,
emoji and other previously valid controls. Existing enum/UUID/name/version/time
restrictions remain; no broad ASCII restriction is added. This is a coordinated
**unreleased v1** update, not a v2 service or a public `contractVersion` field.

Evaluation is precisely:

```json
{
  "context": { "organizationId": "11111111-1111-4111-8111-111111111111" },
  "flags": [{ "name": "llmo.example-feature", "expectedType": "boolean" }],
  "known": {
    "context": { "organizationId": "11111111-1111-4111-8111-111111111111" },
    "results": {
      "llmo.example-feature": {
        "flagId": "33333333-3333-4333-8333-333333333333",
        "type": "boolean",
        "evaluationRevision": { "definition": "12", "managedOrganization": "3" }
      }
    }
  }
}
```

`known` is optional and top-level; it is never a targeting override. Reject any
duplicate flag name, including same-type duplicates, with 400
`DUPLICATE_FLAG_NAME`; conflicting expected types cannot be reconciled. Reject
unknown envelope fields. A validator for an unselected name is an invalid request.
Return exactly one result per selected full name, never a partial/truncated map.

### Context and normalization (not authorization)

`FlagContext` has exactly the eleven approved optional fields. `brandId` and
`siteId` require `organizationId`. Accept allocated RFC UUID versions **1–8**
and either hex case, matching `src/index.js:147–160`; reject nil/reserved
versions and non-RFC variants. Normalize UUID-typed fields to lowercase before
resource lookup, context identity, targeting comparison, group sorting and
cache/known comparison. Wire UUID output is canonical lowercase.
Do **not** lowercase names, IMS IDs, user keys, tier, environment or other
targeting strings; do not trim, infer or add context fields. Normalize UUID-typed
literal rule predicates the same way after validating their attribute's shape.

Exact context means the normalized supplied field set and values, independent of
object key order. Omitted differs from present. Authorization lookups must not
inject brand, primary site, viewer, entitlement, product or user into targeting.
`resourceImsOrgId` with an org must agree with its trusted resource identity.
Supplied human viewer/user attributes must match the verified session. Site
ownership and any declared brand/site relationship must be checked against
current resources. Scalar product/tier/entitlement/environment inputs do not
grant permissions or require a new registry.

Humans need an authorizable target, or separately approved internal/global
evaluation authority. Context shape validation alone never grants access.
Resource lookup outages are request-wide operational errors, not false.

### Results, precedence and complete revisions

Authorize the current context **before** reading/considering validators.
Processed batches return 200, including mixed `ok` / `unchanged` / `error`.
Authentication, denied context, malformed envelope, request-wide storage/resource
failure or exhausted budget returns the registered non-2xx error. Never 304.
All contextual successes **and failures** are `Cache-Control: no-store`; bind
Fastly/API Gateway accordingly.

Precedence is disabled > managed brand > managed org > active-scope Boolean
customer choice > first ordered matching rule > default. Org choice applies to
brand context when org scope is active; brand-only context state never enters an
org-only decision. Rules AND their conditions, `in` means literal alternatives,
and missing required dimensions do not match. Groups are static organization or
owner-pair brand sets, never user/site/Semrush/dynamic/nested sets. A required
missing/unavailable group is an explicit error, not confirmed nonmembership.
Unconditional higher-priority decisions need not inspect lower group rules.

### Timestamp roles (LLMO-10007)

The approved output/input distinction is recorded in the existing architecture
[design](https://github.com/Adobe-AEM-Sites/mysticat-architecture/blob/main/platform/design-feature-flag-service.md#timestamp-roles--llmo-10007-2026-11-17).
It does not change frozen v1 schema or fixture bytes.

Management cutoff **inputs** retain the broader pinned Ajv/addFormats domain,
including accepted case/separator/offset forms, valid leap cutoffs, year zero and
fine fractions within existing budgets. Keep original decoded filter text for
forwarding and cursor binding. Native filtering parses once: valid leap cutoffs
ceil to the next whole UTC second; ordinary sub-microsecond fractions ceil to
the next native microsecond, preserving history `>=` and not-requested `<`.

Server-produced timestamp **outputs** use calendar-valid normal server-owned
dates with four-digit years excluding `0000`, ordinary seconds, `T`, and explicit
`Z` or a colonized numeric offset. Fractions preserve native stored precision
(PostgreSQL microseconds here), not arbitrary-length fractions.
Do not force UTC-only output or round through JavaScript milliseconds.
Typed PostgreSQL DTO timestamps follow the read session's TimeZone, whereas
already-stored `sourceChangedAt` JSON strings retain their write-time spelling.
There is no unique-string-per-instant guarantee. Actual writer/session output
must be qualified before activation; examples do not attest deployed settings.

SDKs accept that produced profile and preserve their existing lowercase,
ordinary-offset and nine-digit acceptance. Their intentional space/long-string
rejections remain. The wider schema-valid result domain is not a promise that
the service emits every spelling or that SDKs accept every invented result.
Additive [Time fixtures](../../test/fixtures/feature-flag-service/time/v1/cases.json)
separate management inputs, produced outputs and retained SDK acceptance using
complete envelopes; consumer copies are SHA-pinned and offline. No runtime
validator, timestamp ordering or revision identity changes are implied.

`ok` includes `flagId`, `type`, typed `value`, `disabled`, the composite
`evaluationRevision`, `reason`, and `governingChangedAt`. `ruleId` is required for
`RULE`; `governingScope` for managed/customer sources. Governing time is the
server-recorded modification time of the winning disabled setting, assignment,
choice, rule or default—not request time, usage time, actor time or generic
metadata edit time. MDS must retain sufficient field/source change times to
produce this correctly; the definition/snapshot `sourceChangedAt` map supplies
disabled/disabledValue/default/self-service and per-rule times. Its rule keys
must exactly cover current rule IDs; ordering changes advance affected rule
times. Include required governing membership/active-policy changes when they
change the winning source. `evaluationChangedAt` is the definition's aggregate
evaluation-change time, not a substitute for source-specific time.

All version components cross JSON as canonical nonnegative decimal **strings**
(PostgreSQL bigint range, at most 9,223,372,036,854,775,807). They are opaque
identities to clients, not numbers to increment, order or compare by magnitude.
`evaluationRevision` remains an **object**: definition evaluation version,
observed applicable managed-org/brand and active-choice slot versions, and the
`groups` vector. Immutable `flagId` is separately required. No extra evaluation
token or management ETag is substituted.

Record every slot/member observation needed to justify the decision, including
absence that allowed fallthrough. Use stable version `"0"` for never-present
absence; removals retain advanced versions. Include only active applicable
choices. Group observations are deduplicated and sorted by canonical `groupId`;
each carries the exact positive **or negative** membership version for the
explicit context. Do not use a whole-group/member-list counter. No metadata,
usage, capability-only, inactive-choice or unrelated-target invalidation.

Only exact full-name/type/flag-ID/complete-revision comparison under the exact
context can produce `unchanged`. It has no value and is authoritative only when
merged into the complete matching baseline retained for that request. Without
that baseline, fetch the affected selection without `known`. A missing group
component, replacement generation or changed membership returns a full result.
Errors have no value; neither errors nor client fallbacks become validators.
Successfully merged unchanged decisions have SDK `source: "server"`; source is
SDK metadata, not an alternative to HTTP provenance.

## Conditional writes and migration conditions

Strong quoted ETags use the opaque `ff1.` format. Bind them to immutable root
generation, record kind, full owner target and that record's own version.
Definition edit/evaluation/write-policy, prefix edit/policy, group metadata,
each managed/customer slot and each member have independent versions.
Do not expose bigint versions as unsafe JSON numbers.

The OpenAPI `x-condition` register is normative: `match-only` declares only
required `If-Match`; `create-only` only required `If-None-Match: *`;
`exactly-one` declares both optional parameters with mandatory server-side
exclusivity. A forbidden header is not advertised as an optional input. Header
parameter declarations alone cannot encode cross-header exclusivity in OpenAPI;
the condition vectors pin both/neither/malformed rejection as well.

* Definitions/groups create with `If-None-Match: *`. Definition PATCH/DELETE,
  group metadata/delete and prefix active-list/policy edits require their own
  `If-Match`. No unconditional force-write path.
* Managed PUT and customer PATCH set with exactly one strong `If-Match` or
  first-create `If-None-Match: *`. A create condition means **never-present in
  this generation**, not simply no live row. After reset, use the unset
  tombstone's ETag. Reset always requires `If-Match`, including a no-op reset.
* Each target mutation supplies `X-FF-Parent-Id`, including first creation, to
  prevent a stale name-only writer from populating a replacement generation.
  Member paths already contain immutable group ID; create-only/member ETags
  protect the exact member independently of group metadata.
* Both/malformed conditions are 400; absent conditions 428. Stale ETag is 412
  `CONDITION_FAILED`, generation mismatch 412 `GENERATION_CHANGED`, approved
  parent revision mismatch 409 `PARENT_CHANGED`, authorization-policy change
  409 `POLICY_CHANGED`. A no-op checks conditions first: stale requests cannot
  be called successful merely because the desired scalar happens to match.
* Actual no-ops preserve values, ETags, versions, governing times and audit.
  Real changes atomically persist live state, durable version and audit.
* PUT/DELETE always mean **managed** state. PATCH always means **customer**
  state, accepting exactly `{"value":true}`, `{"value":false}`, `{"reset":true}`.
  Customer GET returns only the saved choice/ETag. PATCH returns choice and
  authorized effective decision so saved true is not misrepresented as enabled.
  Scope inspection/inventories are management-only.

### Same-write customer snapshot and failure boundary

The service-only `wrpc_fflags_write_choice` success/no-op response requires
`{status,slot,evaluationSnapshot}`. Its snapshot reuses the ordinary
`SnapshotFlag` **data branch**, constrained to a Boolean definition and Boolean
managed/customer slots; an error-only or data-plus-error snapshot is not a
successful mutation response. Ordinary snapshots support all five types and
share the compact `EvaluationDefinition`, Rule/condition/type constraints,
SourceTimes, slots and positive/negative group observations. Management
`Definition` wire fields and constraints are unchanged.

The compact definition contains flag ID/name/type, disabled/default outputs,
rules, evaluation version and source-specific times; optional self-service
contains only scope. It excludes owner/description, prefix and write-policy
metadata, management ETag/edit versions, usage and generic creation/update
times. Do not copy raw management definitions into evaluation snapshots.

Evaluate exactly the normalized path target: `{organizationId}` or
`{organizationId,brandId}`. Do not add ambient/session dimensions. The returned
`slot` is the saved target choice, not necessarily the snapshot's active
`selfService` slot: management may reset a retained inactive choice while
evaluation uses another active choice or none. Enforce equality only when the
written scope is the applicable active scope.

MDS must construct one coherent post-DML snapshot **before commit**, seeing its
own write/reset and exact dependency/absence versions. Reuse the ordinary
snapshot projection, not an independent reader or a SQL evaluator. A STABLE
helper label alone does not establish own-write visibility. Snapshot dependency,
validation, byte or deadline failure must roll back choice, tombstone/version
and audit together. Preserve current policy/resource checks and deterministic
locks; no broader locks, network or JS inside the transaction. This is a
coherent observation, not a guarantee of latest state at commit or HTTP delivery.

After acknowledged commit the API applies its pure JS evaluator to that
snapshot: **one write RPC, no extra snapshot read and no usage RPC/observation**.
This remains a settings operation, not feature use; ordinary batch usage
semantics are unchanged. HTTP success retains actual `changed` and saved
`choice`/ETag. `effective` is either Boolean `OkResult` or exactly
`{"status":"error","code":"EVALUATION_FAILED"}`, with no value or validator.
API validation/evaluation/serialization failure after acknowledged commit
cannot prove rollback or justify a fabricated false. Lost RPC/HTTP responses
can leave outcome unknown; reconcile through authorized settings/ETag reads,
not automatic mutation retries. Recovery reads are not the normal success path.

The entire writer RPC shares the existing 2-second statement/250-ms lock
budgets within the 5-second request deadline, including contention retries;
do not restart budgets for snapshot construction. Enforce 64-KiB definition
and 1-MiB response limits on escaped UTF-8 bytes with envelope overhead before
commit; no truncation or arbitrary catalogue/group-count limit. Measure lock
hold time, pool headroom and serialization cost before activation.
`choiceWriteSnapshots` and failure vectors prove portable fixture consistency,
**not SQL implementation**. Own-write visibility, concurrent dependency/owner
changes, fault-injection rollback and byte/lock/deadline behavior remain explicit
downstream PostgreSQL release gates in `deployment-inputs.json`.

Customer mutation rechecks undeleted Boolean parent, exact active scope,
flag-write-policy version and resolved capability. Inherited authorization also
rechecks prefix ID/policy version; explicit overrides have no prefix-version
dependency. Reauthorize or fail on a changed policy, never commit under a stale
grant. Audit records capture verified actor, reason, changed fields/slot state,
resolved requirement/source and policy versions. Ordinary users cannot reset an
inactive scope; verified management may explicitly reset retained choices.

Slot audit changes require `flagId`, the exact normalized `target` and
`slotKind`. Human/technical customer changes also require the policy basis;
`management_reset` can describe only an actual customer reset to unset, not a
set-true/set-false authorization shortcut. Lifecycle cleanup retains its exact
source owner pair without fabricating a customer capability grant. Member,
definition, group and prefix changes require their corresponding immutable root
IDs (and exact target for member changes). Customer inventory and audit slots
use Boolean/unset validation just like customer settings/snapshot responses;
managed slots retain all five scalar types.

Migration is restricted management HTTP, not direct storage. Definition imports
use `MigrationCreateDefinition` plus `If-None-Match: *`; child managed imports
use their ordinary value body plus create-only and the five `X-FF-*` headers in
OpenAPI: immutable parent ID, approved definition **edit** revision, import ID,
manifest digest and source-record digest. All are checked together at commit.
Imported definitions' parent field is absent; children require it.

The transaction retains an immutable receipt with source digests, imported root,
approved parent, result ETag and commit time. Return full receipt DTO with the
import response and its ID in `X-FF-Receipt`. A lost-response retry can return
200 `resumed` only when the exact import identity/digests/target/generation/
parent guard and unchanged imported result match its committed receipt. Return
409 `IMPORT_CONFLICT` for a different receipt, collision or later-modified result;
no force overwrite even if the legacy timestamp is newer. Parent/generation/
condition failures remain explicit. Receipt lookup and mutation are one
transaction. Existing new values always win.

Definition-create 200 is exclusively a receipted import resume, never a bare
definition. Initial 201 and resumed 200 imports for definitions and org/brand
managed assignments declare `X-FF-Receipt`, equal to `body.receipt.receiptId`.
That header is mandatory for import bodies, not ordinary non-import creations.

Deletion before elapsed 86,400,000 ms releases the name; **at** or after that
boundary it remains permanently reserved with its type. Server creation time is
immutable. Recreation gets a fresh flag ID, empty target state and new lineage;
old history remains rooted in the original generation.

## MDS and API module boundary

The versioned [RPC manifest](contracts/v1/rpc-families.json) is exhaustive for
this handoff; each call has one `p_request` JSONB parameter and a strict DTO.
These are API adapter interfaces, **not claims that SQL functions exist**.

| Surface | Owning implementation and contract |
| --- | --- |
| Typed evaluate/preview | API JS authorization and pure precedence/rule evaluation; no self-HTTP call. Ordinary JS/Python/browser clients call HTTP only |
| `rpc_fflags_snapshot` | MDS coherent definitions, exact-context slots, positive/negative groups and versions; API constructs the observed evaluation revision |
| `wrpc_fflags_{create,edit,delete}_definition` | MDS immutable ID/name/type/binding, reservation, refs, current conditions and audit |
| `wrpc_fflags_write_{managed,choice}` | MDS exact slot, current owner/parent/policy/absence locks, type constraints, tombstones/receipt/audit |
| Group/member and prefix functions | MDS bounded keyed mutation, independent revisions, group-reference RESTRICT and retained prefix defaults |
| Protected `read_*`, `list_*`, `inspect_scopes` | Service-only definition/group/prefix/customer-slot reads, scope inspection, inventory/history/prefix impact; API performs application authorization first |
| `wrpc_fflags_record_usage` | MDS server-time monotonic/coalesced per-generation observation; best effort, no edit/semantic locks |
| Infrastructure | Existing pooled writer PostgREST, ordinary project roles/grants, schema-cache reload and existing API endpoint/origin bindings |
| Dashboard | Existing **Mystique Operations** screens/settings overlay and deployment; no new host/app, React rewrite, Semrush project hierarchy or API relocation |
| Corporate clients | `Adobe-AEM-Sites/spacecat-shared`; publish `@adobe-aem-sites/spacecat-shared-fflags-client` through corporate `npm-adobe-release`, not public-npm fallback |

Pin **all** snapshot/query/mutation traffic to canonical `data-svc.internal`.
`data-svc-balanced.internal` may route ordinary `rpc_*` to replicas even on POST;
`wrpc_*` writer routing alone does not make snapshots writer-consistent. MDS
deploys compatible dbmate DDL, constraints, grants and schema-cache reload before
pinned API clients; support existing released signatures through promotion and
rollback. No direct SQL Lambda pool.

One snapshot uses one STABLE SQL statement/function, or separately proven
multi-statement isolation. Each flag's dependencies must be coherent even if
internal chunks need not share one global snapshot. Discover/deduplicate group
reads without conflating contexts. Return no storage chunk as FLAG_NOT_FOUND on
operational failure. No SQL rule engine, arbitrary CRUD/SQL, function per flag,
whole target/member-array replacement or legacy-provider lookup.

Mutations share deterministic root/resource/slot/member/absence locking,
current-state checks, native uniqueness/FK/type constraints and atomic audit.
Acquire stable key/absence locks before row locks in globally sorted
`(root-kind, root-ID, organization-ID, brand-ID-or-org-sentinel, slot-kind)` order;
all competing insert/move/delete/policy/reference paths must obey the same
MDS-owned lock order. This is a required protocol, not an approved SQL lock
implementation. Retry only bounded serialization/deadlock contention; stale
conditions are never overwrite permission.

MDS owns final private `fflags` DDL/encodings, not API source. Keep normalized
live managed/customer/member links on native org and composite
`brands(organization_id,id)` FKs. Keep permanent slot/member versions and audit
without live-resource FKs; constrain immutable root flag/group identity.
Hard org/brand delete cascades **only live links**, with restricted mutation/
trigger maintenance of exact tombstones/audit; cleanup failure rolls back the
root operation. Never cascade history, definitions, groups or business data.

Owner moves remove **all old-pair** live links with tombstones/audit before owner
update in the same business transaction. No `ON UPDATE CASCADE`, `SET NULL
brand_id`, copy/transfer or destination enrollment. NO ACTION/RESTRICT blocks
bypass. Move-away/back cannot resurrect state. Rename, pending status and primary
site changes are non-events. Site delete/move does not erase otherwise valid
brand-pair links; old org/site context becomes invalid. Literal ID/URL predicates
are not enrollment FKs or existence authority; do not broaden/delete whole rules.
Referenced groups stay RESTRICT for **every undeleted flag**, including disabled.

Business admission/Brand24 authority remains gated by LLMO-9645/9649: a business
transaction needs approved current new-state dependency and absence locks through
commit, not an earlier API Boolean, unchecked ETag or independently fetched RPC.
Preserve unrelated move behavior/non-flag child co-movement. Do not activate
affected migrations before this released prerequisite.

## Identity, storage and operational gates

The [deployment register](contracts/v1/deployment-inputs.json) is the authoritative
input checklist, **not a sign-off**. Every external approval is pending,
`enabled: false`, with a domain owner and **Aurelio** routing. No actual
client IDs, SitesInternal IDs, credentials, origins or permission equivalences
are invented here.

* Validate supported Adobe/IMS token/session issuer, class, validity,
  client/audience and origins; independently verify immutable SitesInternal
  membership. Okta login or the generic admin predicate is insufficient.
* All-target evaluation needs explicitly registered authority, not existing
  discovery/readAll rights. Until the owner approves its exact capability and
  session binding, deny that path. Current S2S discovery does not grant customer
  operations: see the local [consumer guide](../s2s/CONSUMER_INTEGRATION_GUIDE.md)
  and [discovery boundary](../s2s/READALL_CAPABILITY_DESIGN.md).
* Capability catalogue syntax does not approve dynamic scope mapping. LLMO brand
  grants / ASO site grants do not imply org-wide authority. Missing/cleared
  defaults, unsupported staff/customer/legacy mapping or revoked grants deny
  writes. Authorization outages remain explicit 503, not false or silent denial.
* Technical accounts have no mutation rights by default; approve narrow
  identity/environment/flag/operation scopes separately from evaluation.
* Storage is developer encapsulation and a paved road, **not an adversarial
  barrier against trusted engineers**. Reuse existing Aurora/PostgREST, ordinary
  project roles/grants, private implementation tables and managed APIs/libraries.
  Keep normal SQL hygiene: qualified relations, safe function/search-path
  configuration and appropriate grants. No extra PostgREST service/deployment,
  isolated issuer/signing/key-to-role approval, signer gateway or forged-signer
  proof is a prerequisite. This does not remove customer/tenant/operator API
  authorization or any identity, membership or capability approval above.
* Managed HTTP adapters and the API JS evaluator remain the initial engineering
  plan. Shared JS/Python libraries are an accepted reuse option, not a second
  evaluator implemented here. No new direct SQL pool, engine or UI is introduced.
  Readers and values migrate together to authoritative new state; no runtime
  legacy fallback, mirror, synchronization or dual write.
* Existing Mystique Operations hosts/workflow must gain approved API token/
  audience/origin binding. Legacy production write refusal applies only to
  legacy actions; authorized **new-service** production kill remains supported.

Engineering budgets are conservative baselines, **not measured capacity**:
256 KiB request, 1 MiB response, 64 KiB definition, 25,000 literal comparisons,
5 s request, 2 s SQL statement, 250 ms lock timeout, two storage calls in flight
per request, at most two contention retries with 25/75 ms backoff within the
same deadline, and no automatic HTTP mutation retry. Rule/condition/literal
and string/name shape bounds are in JSON Schema. Each candidate in a literal
membership test counts work; account for referenced groups and serialization
before accepting. Reject explicit 413/429/503 before returning partial results.
There is **no public flag-count cap** derived from storage item limits.
Measure deployment-wide concurrency/pool headroom; do not provision new pools
or claim per-request concurrency alone bounds the service.

Inventories use opaque keyset cursors bound to endpoint, filters, principal and
environment (default 50, maximum 200), current authorized data and stable
ID tie-breaks. No offset/array replacement or silently truncated results. Cursors
are not evaluation validators or proof of a historical snapshot; consumers
requiring frozen migration input use protected exports. Invalid/cross-filter
cursors return 400, not a restarted or partially different inventory.

Assignment inventory `value` query parameters use OpenAPI `content:
application/json` with the shared `Scalar` schema. Decode JSON exactly once,
without coercion: Boolean `false` differs from string `"false"`, and JSON-looking
strings remain strings. There is no separate encoded-string character cap.
The **aggregate percent-encoded origin-form request target** (path and complete
query) has an **8192-byte engineering baseline, PENDING actual gateway/Fastly
measurement**. Count transmitted UTF-8 bytes after escaping, not decoded
characters or just the value parameter. Reject excess with explicit 414
`URI_TOO_LONG`; never truncate values, filters or results. JSON controls,
quotation marks, Unicode UTF-8 and surrogate escape spellings have different
expansion costs. No guarantee that every maximum-sized valid scalar fits a URL
is made, and no new POST query endpoint or hash filter is introduced. Measure
and approve or lower this baseline before activation in each environment.

Use millisecond UTC server timestamps and at most 60-second usage coalescing.
Authorized full/unchanged evaluations count; previews, settings, scope/history
reads do not. Failed usage writes emit low-cardinality metrics; no request
payload, user context, actor inventory or scalar values in ordinary logs.
Default 90-day stale candidates are advisory, not automatic deletion. No
automatic version/audit purge in v1; owner-approved retention work is required.
Protected migration snapshots have a 30-day *baseline* retention pending wave/
job-lifetime and security-owner approval, not a live storage policy.
Keep existing browser 120-second refresh-on-use and prepared-run boundaries;
no idle polling, producer fetch or per-request legacy fallback.

## Acceptance and handoff map

| Acceptance area | Artifact/test evidence here | Required downstream gate |
| --- | --- | --- |
| Five types, false/unset/error, explicit context | `schema-cases.json`, strict Ajv tests | Runtime parser/evaluator response conformance; Python adapter consumes same vectors |
| Precedence, rules, prefixes, live capability inheritance | `semantics.json`, small test-only fixture-consistency models | API evaluator and dynamic auth tests; no model is production code |
| Complete revisions/negative groups, mixed conditional results | `evaluation.json`, schema/conditional tests | JS/Python baseline merge, recovery, authorization-before-validation and group-change tests |
| Independent ETags, no-op, parent/generation/policy/import conflicts | RPC DTOs and write vectors | MDS absent-row races, current policy locks, exact receipt resume, atomic audit/rollback |
| Resource moves/deletes and correction boundary | Lifecycle/correction vectors, README | MDS native FK/trigger/transaction/concurrency tests and business-authority approval |
| Legacy preservation | Separate standalone OpenAPI, compatibility vectors, no legacy source changes | No caller migration until released prerequisites; explicit retirement only |
| Storage encapsulation and real API authorization | Encapsulation policy, authorization vectors and input register | Normal SQL/project-role checks plus real API token/tenant/operator tests and approved mappings, not isolated-signer proof |
| Full API/storage/module/UI/publication handoff | Standalone OpenAPI, 24-family RPC map, input register | Independent coordinator review, compatible MDS/API/UI/package releases and corporate install smoke |

Run from the API worktree with existing Node 24.15.0:

```sh
mise exec node@24.15.0 -- npm run test:files -- test/openapi-contract/feature-flag-service.test.js
mise exec node@24.15.0 -- npx redocly lint docs/openapi/feature-flag-service.yaml --config docs/openapi/redocly-config.yaml
ESMOCK_GUARD_STRICT=true mise exec node@24.15.0 -- npm run lint
mise exec node@24.15.0 -- npm run docs:lint
mise exec node@24.15.0 -- npm run type-check
mise exec node@24.15.0 -- npm test
```

Tests compile every public/RPC schema offline and validate all positive and
negative examples without coercing input. Semantic models validate the fixtures,
**not** an as-yet nonexistent runtime/SQL/auth implementation. No real API,
database, vendor, credential or production experiment is part of this task.
Scout CLI/MCP was unavailable; local evidence is **UNINDEXED**, from the approved
spec/ticket and known source files (`src/index.js`, legacy flag controller/DTO/
storage/OpenAPI, capability catalogue, `package.json`, `.npmrc`, testing guide).
No policies, lockfiles, legacy routes or generated active docs are changed.
The Nov16 follow-up also tightens the already-merged auth text/context validation;
it does not implement other feature-flag controllers or cut over callers.
