# Same-database authority replacement — LLMO-9645

**DRAFT / owner-mandated current-behavior preservation / not activation approval.** This is the
API-owned handoff to LLMO-9649, not SQL implementation or a replacement platform
spec. General evaluation stays in API JavaScript. No deployed database
definitions were queried. A passing fixture test is not a two-session SQL test.

Platform authority: the approved design's **Existing database business guards**,
resource lifecycle, migration and acceptance sections; parent-reported
[architecture PR 266](https://github.com/Adobe-AEM-Sites/mysticat-architecture/pull/266)
merge `9780082`. The local approved `plans/feature-flag-design.md` was read;
that merge object is not present in the local architecture clone and was not
independently fetched. This draft addresses only the component integration work.
It does not amend the released `contracts/v1/` artifacts.

## Evidence and status

The machine-readable inventory is
[`invariants.json`](../../../test/fixtures/feature-flag-service/database-authority/invariants.json);
[`races.json`](../../../test/fixtures/feature-flag-service/database-authority/races.json)
contains deterministic schedules and downstream assertions. Source commits,
file hashes and line ranges are recorded there. All IDs in examples are synthetic.
Owner/census labels resolve through `resourceBindings`; they are not public
request DTOs. Schedule outcomes are logical harness assertions, not newly
allocated HTTP/SQL error codes. SQL adapters must also assert the applicable
existing denial/conflict/unavailable taxonomy.

| Evidence | Source observation, not a live-deployment claim |
|---|---|
| API base `07932bdd40bfb592d5a2e9a8798ac02ed3d76ce1` | Managed pre-vendor admission and final write are separate PostgREST calls |
| MDS clean local `bf14577795e1087adac023c707e4b37c6503d8d9` | Resolved `db/schema.sql` is the primary source; named migrations establish rationale/grants |
| `20261020160000_brand_primary_binding_admission.sql` | Qualification publisher/revoker rules, shared validation and successor RPCs |
| `20261104102131_brand24_entitlements.sql` | Explicit entitlement grants, deferred final-state revocation, no automatic restoration |
| Existing MDS tests | Source assertions were inspected, not executed or represented as deployed evidence |
| API scope resolver/tests and `serenity-active` reader | Current code supports brand overrides; absence of brand rows preserves historical org-only fallback. Actual deployed usage is unverified |

### Complete authority-path inventory

| Path | Current responsibility that must survive replacement |
|---|---|
| `_validate_brand_primary_binding` → `wrpc_admit_brand_primary_binding` | Point-in-time admission only; no reservation or final-write authority |
| `_validate_brand_primary_binding` → `wrpc_write_brand_primary_binding` | Recheck current gate/business dependencies and atomically persist allowlisted metadata/binding/status |
| `wrpc_set_brand_primary_binding` | Existing older CAS API: occupied-site rejection remains; not a shared-site eligibility authorization |
| Direct `_validate…` call by an existing trusted writer | Validation/locks only; same-transaction write still required; an earlier successful helper call is not a durable grant |
| Direct trusted `brands` DML | Preserve the explicit existing same-org sharing exception; do not silently tighten business policy |
| Qualification INSERT / `revoked_at` UPDATE | Latest allocation order, immutable revision, irreversible revocation and no resurrection of older evidence |
| `wrpc_set_brand24_enabled` | Explicit grant/revoke; owner-pair/deleted-brand checks; current Serenity required for grant; idempotent result |
| `clear_brand24_on_serenity_revoke`, three deferred flag triggers | Reconcile old and new affected scopes against final state in the mutation's transaction |
| `clear_brand24_on_brand_move`, deferred brand trigger | Recheck existing entitlement against destination state without copying new enrollments |
| `_clear_brand24_without_serenity` | Per-org grant/revoke serialization; deletes entitlement only, never the Brand24 project or brand |
| `wrpc_move_brandalf_org`, direct owner updates and root deletes | New-state old-pair cleanup before ownership mutation; preserve unrelated business co-movement |
| `rpc_org_move_preview` | Legacy flag counts are an advisory migration dependency, not transaction authority |
| Brand-context/default-market/prompt-preference writers | Unrelated metadata behavior remains; default-market/prompt writers intentionally preserve the editor token and restore their temporary GUC |
| `fflags.cleanup_assignment` / `cleanup_member`, native FKs | Exact permanent tombstone/version/audit advancement on live-link removal; cleanup error aborts root work |
| Trusted maintenance / SECURITY DEFINER / installer paths | Same declared transaction/lock protocol; ordinary grants and safe SQL, not adversarial isolation against engineers |

Connecting API paths are pinned in the inventory: `primary-site-admission.js`,
all binding call sites in `brands-storage.js`, async provisioning admission,
`onboard-brand24.js`, and Market Discovery's additional API safety check.
Those source checks are not substitutes for same-transaction DB authority.

## Invariants to preserve, not new policy

1. Keep exact resource tenancy, immutable identities, brand `updated_at` CAS,
   active-brand primary-site requirement, metadata allowlists/limits, name and
   workspace uniqueness, restoration restrictions and provisioning-attempt guards.
   The binding routine's `skip_updated_at` rejection is not a blanket prohibition
   on unrelated metadata helpers that deliberately preserve that token.
2. New sharing requires organization-only `shared_primary_sites`; a brand
   assignment cannot enable it. Serenity eligibility is checked for **every**
   current non-deleted owner plus the candidate, including pending owners and
   existing candidates whose pointer is absent.
3. Use latest qualification by database `publication_order`, not timestamps or
   commit order. Pin its revision across admission/vendor/final persistence;
   reject revoked, superseded, wrong-census or incomplete evidence. Never revive
   an older revision because the newest one is revoked or hidden by a lock/RLS.
4. Require the exact owner census, per-owner weekly/daily/manual/queued/retry
   dispositions and evidence, nonempty org workspace, and distinct non-root
   brand workspaces. Preserve the existing candidate-only provisioning-stage
   pointer exception; it is not permission to promote an unready sibling.
5. Existing unchanged binding/status/workspace saves, clear/delete and valid
   disconnect recovery are not new-sharing enrollment. Do not retroactively
   detach established bindings when rollout is disabled.
6. Brand24 grant is explicit business state, not cached flag truth. A confirmed
   ineligible final state atomically removes affected entitlements. Turning
   eligibility on never creates them. Preserve the project ID and unrelated data.
   A false intermediate state replaced by true in one transaction is distinct
   from a committed revoke followed by a later enable.
7. An error/denial is not a Boolean false. Keep existing API 404/409/503 taxonomy
   and SQL conflict/constraint/cancellation causes. Failed lookup or inability
   to establish current authority aborts; do not silently erase entitlements on
   an evaluation outage.
8. Same-transaction hard-delete cascades and old-owner cleanup are already
   decided. Delete live managed/customer/member links, advance exact ledgers and
   audit, then change owner. No transfer, destination enrollment, `brand_id`
   widening to NULL, history/resource FK blocker or unrelated-target revision.
   Move-away/back must not resurrect old choices.
9. A site, primary-site or pending-status change is not by itself a flag
   enrollment event. Preserve existing business FKs and cascades (the current
   `brands.site_id` FK cascades deletion of its brand); do not add a direct site
   FK to flag enrollment. Genuine brand/org hard deletion still cleans live links.

## Owner direction: migrate all existing Serenity behavior

**Decided preservation mandate, not another generic policy question.** Aurelio
explicitly directed like-for-like migration of **all existing Serenity on/off
controls, capabilities and side effects**. Do not omit Serenity, retire or freeze
its control as a shortcut, or replace it with fixed business state. No signed
approval from other owners or deployed-state proof is implied.

The initial migration reproduces current managed-Boolean semantics for only the
two existing DB business gates:

* **Serenity:** an explicit brand value overrides the org value; absent brand
  state falls back to org; both absent resolve off. Brand true can enable under
  org false, and brand false can hold back under org true. Org-only readers use
  org state, not an arbitrary brand row. Historical datasets without brand rows
  preserve their org-only behavior.
* **`shared_primary_sites`:** org-only state, absent/off by default; a brand row
  must not enable shared-primary admission.

Existing on/off actions map to managed set-true/set-false. **Off is not reset**:
removing a brand false could expose an org true and invert the intended control.
Org writes leave brand overrides intact; an imported true is not implicit
customer enrollment. Intentional unset/reset remains a distinct operation.

Evidence: `feature-flags-storage.js:145–166`, its tests `604–632`,
`serenity/serenity-active.js:276–313`, and admission migration `294–295`.
The 24 `migrationParity` vectors exercise these combinations against the current
API resolver. They prove code/fixture parity, not actual production brand usage,
every caller's side effects, SQL races or completed migration.

Existing managed Boolean settings, defaults and precedence are the migration
baseline, **not blanket approval of permanent targeting bans**. Ordinary flags
remain full-featured. Richer rules/groups/customer modes beyond the initial
migration are future extensions with the necessary conformance and atomicity
evidence; they do not block moving the existing controls or unrelated foundation.
`conditionalDependencySchedules` records those extension cases, not mandatory
new features for the first migration or authority to discard existing behavior.
If a concrete implementation restriction would lose an existing capability,
bring its exact source and counterexample to Aurelio before binding it.

**Preserved compatibility, not a second approval blocker.** Current source test
`test_direct_same_org_sharing_remains_unrestricted` intentionally permits
trusted direct same-org owner creation without qualification. Preserve that
exception under unchanged business behavior and the non-adversarial internal
boundary. No tightening is proposed. Transaction/phantom fencing remains
necessary; developer access does not confer API customer authority.

No signed approval, approved production binding or deployed-path equivalence is
claimed. Fixtures record the preservation mandate as decided while keeping
activation disabled: fanout, lock-order, SQL correctness and deployment evidence
remain implementation/activation gates, not a new approval hold on like-for-like
behavior.

### End-to-end baseline and development parity

Parent-created [LLMO-9974](https://jira.corp.adobe.com/browse/LLMO-9974) tracks the
complete Serenity-control baseline and development parity handoff. It depends
on LLMO-9649 and LLMO-9651 and feeds pre-cutover readiness LLMO-9673; actual
production activation remains LLMO-9674. No extra reverse dependency is added.
Baseline/dev evidence must cover existing on/off/settings and caller-specific
error/cache behavior, org/brand precedence, workspace/provisioning constraints,
shared-primary admission/final persistence, Brand24 explicit grant, atomic
disable/move revocation and no auto-restore. The parity ledger must account for
every existing capability rather than treat this fixture matrix as complete E2E
proof. Actual deployed state and dev parity evidence remain unverified here.

## Narrow interfaces and dependency contract

Keep the managed admission/final-write and Brand24 interfaces as initial
engineering boundaries; do not add a public flag-decision Boolean or make a
new network call inside SQL. Preserve current request/return fields, errors,
CAS and qualification-revision transport. Logical gate-name/generation bindings
are operator-owned migration inputs, not customer fields or guessed names.

For each business decision, identify current generation and definition evaluation
version; kill/disabled output/default/rule ordering and literals; applicable
managed org/brand and active-choice scope/value/absence versions; exact positive
**and negative** group membership versions; resource owner pair/site owner,
brand CAS, qualification latest/revocation/census, and relevant workspace state.
Customer writes additionally recheck flag and applicable prefix authorization
versions. Unsupported dimensions/policy shapes cannot be ignored.

Both implementation strategies preserve the existing controls in **one transaction**:
resolve the initial managed-Boolean eligibility from actual new state in a restricted
routine, or revalidate a trusted complete dependency proof and hold all required
locks through business commit. Separate HTTP calls, writer freshness, a cached
Boolean, an opaque unvalidated ETag or only a definition lock do not qualify.

Every applicable semantic mutation family must participate in atomic dependency/
revocation maintenance:
kill/default/off/rules/order, assignments/set/reset/delete, active customer
choice/scope, group references/member add/remove/absence, generation replacement
and resource moves/deletes. Flag metadata, usage, capability-only and unrelated-target
changes do not become semantic invalidations. Evaluate final state before commit;
failure rolls back configuration, business effects, versions and audit together.

## Lock integration: concrete baseline and gated replacement

The existing MDS core order is resource rows → applicable prefix/policy →
name/generation root → group references → slot/member key and ledger. Reuse
`fflags.lock_key('slot', flag_id || '/' || kind || '/' || target_key)` and
`lock_key('member', group_id || '/' || target_key)`, with canonical
`target_key = org_uuid || '/' || COALESCE(brand_uuid,'')`. Keep initial absence
version `"0"` and permanent advanced tombstones. Lock existing and absent keys;
sort multi-resource/root/member identities. Never upgrade or reverse locks
implicitly in a deferred trigger.

Current admission uses org→brand→site plus relation-level brand/flag phantom
fences. Brand24 uses brand-row→org advisory serialization. Do not remove those
fences before the replacement closes owner-census, first-grant, absent-slot,
member and new qualification publication races.

The machine inventory records an **engineering proposal**, not completed SQL:
stable protected-gate fences acquired before resource row work (shared for
business readers/lifecycle, exclusive for gate-semantic edits), then sorted
resource/census keys and the core order above, ending in entitlement rows.
All bound-gate mutation wrappers, final writes, grants, publishers/revokers,
owner changes, cascades and trusted maintenance must enter that same order.
Do not upgrade a shared fence to exclusive after resource locks.

MDS must qualify the exact lock modes/SQL entry enforcement and prove no
resource-first/deferred-trigger inversion; a trigger that first obtains the
fence after locking its root is not that proof. Preserve the existing direct-write
business scope independently of this serialization requirement. Scope/domain discovery
and the complete impacted-entitlement census must be fenced against concurrent
first enrollment before applying any result. Reject over-budget work atomically,
not partially or by adding a storage-item-derived public flag-count cap.
This technical proof is an explicit activation gate. Initial like-for-like
migration is not waiting for another generic business-policy decision.

## Deploy, fence, migrate and recover

1. Record logical gate→immutable new generation/type/context bindings for the
   decided current-behavior migration, preserving the direct trusted exception; obtain
   actual environment function/trigger/grant/caller inventory. Source is not
   deployed evidence.
2. Deploy compatible private core schema/RPCs and normal trusted-role grants,
   then approved business integration and schema-cache reload. Revoke default
   PUBLIC/anonymous privileged-wrapper execution; retain appropriate existing
   trusted roles and legitimate installer memberships. No new signer, issuer,
   PostgREST deployment or gateway approval is required.
3. Deploy compatible managed API/vendor/provisioning callers, keeping current
   public API tenant/operator authorization. Pre-vendor admission remains
   advisory; final failure may leave external work requiring explicit recovery.
   A database rollback does not roll back Semrush or Brand24 network operations.
4. Fence **all** wave legacy writers, including direct SQL, old RPCs, org-move
   flag-copy paths, operator scripts and retries. Export both true/false and
   explicit brand overrides from a writer-consistent baseline with receipts.
   This is the existing bounded wave-fence protocol, not permission to
   permanently freeze Serenity instead of migrating its working controls.
5. Create-only seed/verify new data and business dispositions together; existing
   new values win. Do not infer customer enrollment. Recheck owner pair,
   generation and approved parent revision at import commit.
6. Require the LLMO-9974 baseline/dev parity handoff for LLMO-9673, then canary
   and drain every reader/writer/job/cache under the approved wave. New-path requests use only new
   state. Do not retain the old table as a second veto, mirror, fallback or
   synchronization service. Legacy maintenance for unmigrated cohorts must not
   determine or copy into new authority. Preserve unrelated org-move data work.
7. Commit the explicit new-only boundary, then permit approved new edits.
   After that boundary, rollback means compatible new-store code or audited
   conditional new-state recovery, never a return to the legacy provider or
   rewound versions. Before it, old deployment recovery requires unchanged
   approved frozen baselines and no newly enabled semantics.
8. Retire old dependencies before final DDL, with coverage/drain/export evidence.
   Remove old copy/query paths only when their remaining consumers are covered.
   Keep new lifecycle maintenance and all unrelated business behavior.

## Validation and release obligations

The executable fixture tests check closed shape, invariant/path coverage,
dependency schedules and internally consistent expected effects. Real MDS tests
must run each schedule with two sessions and native locks, including direct and
privileged paths. Required gates: stale admission/final CAS, newest-revoked
qualification and publication races, owner census phantom, distinct workspace,
positive/negative/away-and-back dependencies, concurrent kill/group/slot/grant,
generation replacement, deferred end-state behavior, lifecycle cleanup failure,
deadlock/serialization retry, timeout/privilege/outage and lost acknowledgement.

Keep normal statement/request/lock/serialized-byte budgets explicit and measure
the whole operation. Existing business routines specify a 5-second lock timeout;
setting a function-local statement timeout is not proof of an outer-statement
deadline. New flag-service engineering budgets remain in the unchanged v1
register; business integration must qualify compatible whole-RPC limits.
No test here claims deployed SQL equivalence, approved capacity, additional
signed owner approvals or a successful production wave.
