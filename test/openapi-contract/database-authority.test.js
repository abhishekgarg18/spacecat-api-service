/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { readFileSync } from 'node:fs';
import { expect } from 'chai';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { resolveFlagRowForBrand } from '../../src/support/feature-flags-storage.js';

// Portable fixture consistency, not a SQL evaluator, lock manager or claim
// that these schedules have run against a live/deployed database.
const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const shared = read('../../docs/feature-flag-service/contracts/v1/schemas.json');
const schema = read('../../docs/feature-flag-service/contracts/database-authority-fixtures.schema.json');
const inventory = read('../fixtures/feature-flag-service/database-authority/invariants.json');
const races = read('../fixtures/feature-flag-service/database-authority/races.json');

// Test-only contracts for the particular native operation in every dependency
// example. They are independent of the witness being validated, not a SQL model.
const dependencyOperations = {
  'admission-race-kill': { field: 'definition', actions: ['kill-change-commit'] },
  'admission-race-disabled-output': { field: 'definition', actions: ['disabled-output-change-commit'] },
  'admission-race-default': { field: 'definition', actions: ['default-change-commit'] },
  'admission-race-rule-or-order': { field: 'definition', actions: ['rule-or-order-change-commit'] },
  'admission-race-managed-set': {
    field: 'slot', actions: ['managed-slot-set-commit'], from: [0, false], to: [1, true],
  },
  'admission-race-managed-reset-delete': {
    field: 'slot', actions: ['managed-slot-reset-delete-commit'], from: [1, true], to: [2, false],
  },
  'admission-race-active-customer-choice': {
    field: 'slot', actions: ['active-choice-set-commit'], from: [0, false], to: [1, true],
  },
  'admission-race-self-service-scope': {
    field: 'definition', actions: ['self-service-scope-change-commit'],
  },
  'admission-race-group-positive': {
    field: 'member', actions: ['member-remove-commit'], from: [1, true], to: [2, false],
  },
  'admission-race-group-negative-insert': {
    field: 'member', actions: ['member-add-commit'], from: [0, false], to: [1, true],
  },
  'admission-race-generation-replacement': {
    field: 'generation', actions: ['generation-replacement-commit'],
  },
  'admission-race-owner-move': {
    field: 'owner', actions: ['owner-move-commit'], coupled: ['brandCas'],
  },
  'admission-race-hard-delete': { field: 'owner', actions: ['resource-hard-delete-commit'] },
  'admission-race-qualification-revoke': {
    field: 'qualification', actions: ['qualification-revoke-commit'],
  },
  'admission-race-qualification-publish': {
    field: 'qualification', actions: ['qualification-publish-commit'],
  },
  'admission-race-owner-census-insert': { field: 'census', actions: ['owner-census-insert-commit'] },
  'admission-race-workspace-change': { field: 'workspace', actions: ['workspace-change-commit'] },
  'admission-race-brand-cas-change': { field: 'brandCas', actions: ['brand-cas-change-commit'] },
  'confirmed-negative-member-away-and-back': {
    field: 'member',
    actions: ['member-add-live', 'member-remove-commit'],
    from: [0, false],
    to: [2, false],
  },
  'slot-away-and-back': {
    field: 'slot',
    actions: ['slot-set-live', 'slot-reset-commit'],
    from: [0, false],
    to: [2, false],
  },
};

function assertDependencyWitness(race) {
  const operation = dependencyOperations[race.id];
  if (!operation) {
    expect(race.category, 'unknown named dependency').not.to.equal('dependency');
    return;
  }
  expect(race.category).to.equal('dependency');
  const { field } = operation;
  expect(race.after[field], `named dependency ${field} must change`)
    .not.to.deep.equal(race.before[field]);
  const affected = field === 'generation'
    ? ['generation', 'definition', 'slot', 'slotPresent']
    : [field, `${field}Present`, ...(operation.coupled ?? [])];
  Object.keys(race.before).filter((key) => !affected.includes(key)).forEach((key) => {
    expect(race.after[key], `unrelated witness ${key} must remain unchanged`)
      .to.deep.equal(race.before[key]);
  });
  if (['definition', 'slot', 'member'].includes(field)) {
    const before = BigInt(race.before[field]);
    const after = BigInt(race.after[field]);
    expect(after, `named version ${field} must be monotonic`).to.be.greaterThan(before);
    if (operation.from) {
      const presence = `${field}Present`;
      expect(before, 'declared native starting version').to.equal(BigInt(operation.from[0]));
      expect(after, 'declared native ending version').to.equal(BigInt(operation.to[0]));
      expect(race.before[presence], 'native presence before').to.equal(operation.from[1]);
      expect(race.after[presence], 'native presence after').to.equal(operation.to[1]);
      const delta = operation.actions.length;
      expect(after - before, 'one advance per actual native state change').to.equal(BigInt(delta));
    } else {
      expect(after - before, 'one semantic definition edit').to.equal(1n);
    }
  } else if (field === 'generation') {
    expect(race.after.definition, 'fresh generation starts independently').to.equal('1');
    expect(race.after.slot, 'old generation slot is not adopted').to.equal('0');
    expect(race.after.slotPresent).to.equal(false);
  }
}

function assertNonInvalidatingWitness(race) {
  expect(race.after, 'noninvalidating operation must preserve exact dependency identity')
    .to.deep.equal(race.before);
  expect(race.expected.outcome).to.equal('preserve');
  expect(race.expected.ledgerDelta, 'no semantic ledger advance').to.equal(0);
  expect(race.expected.auditDelta, 'no semantic audit event').to.equal(0);
  const field = {
    'absent-slot-reset-is-noop': 'slot',
    'absent-member-remove-is-noop': 'member',
  }[race.id];
  if (field) {
    expect(race.before[`${field}Present`], 'no-op requires established absence').to.equal(false);
  }
}

function assertPersistedWitness(race) {
  if (race.category === 'rollback') {
    // These schedules have no committed peer write: after is persisted state,
    // not the aborted transaction's speculative working copy.
    expect(race.after, 'rollback must preserve persisted witness').to.deep.equal(race.before);
  } else if (race.category === 'lifecycle') {
    // Chosen illustrative schedules, not a universal CAS advancement rule:
    // the native trigger uses now() and supports explicit skip_updated_at.
    const owners = {
      'move-to-ineligible-owner': ['org-B', 'cas-2'],
      'move-to-eligible-owner': ['org-B', 'cas-2'],
      'move-away-and-back-no-resurrection': ['org-A', 'cas-3'],
      'absent-old-owner-link-noop': ['org-A', 'cas-1'],
    };
    const expected = owners[race.id];
    expect(expected, 'missing lifecycle witness contract').to.be.an('array');
    expect(race.before.owner, 'illustrative original owner').to.equal('org-A');
    expect(race.after.owner, 'scheduled final owner').to.equal(expected[0]);
    expect(race.after.brandCas, 'illustrative move CAS witness').to.equal(expected[1]);
  } else if (race.category === 'qualification') {
    const invalidations = {
      'latest-revoked-not-older-qualification': ['qualification', 'revoked'],
      'unready-or-duplicate-root-workspace': ['workspace', 'root-workspace'],
    };
    const expected = invalidations[race.id];
    expect(expected, 'missing qualification witness contract').to.be.an('array');
    const [field, value] = expected;
    expect(race.after[field], `named qualification dependency ${field} must change`)
      .not.to.deep.equal(race.before[field]);
    expect(race.after[field], 'scheduled qualification invalidation').to.equal(value);
  }
}

function assertObservedParity(parity, scopes, actual, brandId) {
  const expected = parity.scope === 'brand' && scopes.brandRows.has(brandId)
    ? scopes.brandRows.get(brandId) : scopes.orgRow;
  expect(actual, 'actual governing row identity, including false').to.equal(expected);
  let actualSource = 'default';
  if (actual !== null) {
    actualSource = actual === scopes.orgRow ? 'organization' : 'brand';
  }
  expect(parity.expectedSource).to.equal(actualSource);
  expect(actual?.flag_value === true).to.equal(parity.expectedValue);
}

function assertReferences(document, schedules) {
  const sourceIds = new Set(document.sources.map((s) => s.id));
  const invariantIds = new Set(document.invariants.map((i) => i.id));
  expect(sourceIds.size).to.equal(document.sources.length);
  expect(invariantIds.size).to.equal(document.invariants.length);
  const covered = new Set();
  document.invariants.forEach((invariant) => {
    invariant.sourceRefs.forEach((id) => expect(sourceIds.has(id), id).to.equal(true));
  });
  document.paths.forEach((path) => {
    expect(sourceIds.has(path.sourceRef)).to.equal(true);
    path.invariants.forEach((id) => {
      expect(invariantIds.has(id), id).to.equal(true);
      covered.add(id);
    });
  });
  schedules.cases.forEach((race) => {
    race.invariants.forEach((id) => {
      expect(invariantIds.has(id), id).to.equal(true);
      covered.add(id);
    });
  });
  expect([...covered]).to.have.members([...invariantIds]);
}

function assertScheduleOrder(race) {
  // Independent expected session/action pairs, not a copy of the input under
  // validation. All fixture categories must select a complete known schedule.
  const normal = {
    serialization: [['A', 'guard-and-resource-lock'], ['B', 'competing-writer-blocks'],
      ['A', 'business-commit'], ['B', 'mutation-and-revocation-commit']],
    rollback: [['A', 'stage-uncommitted-work'], ['B', 'observe-no-partial-state'],
      ['A', 'abort-transaction']],
    lifecycle: [['A', 'lock-old-owner-live-assignment-and-ledger'],
      ['A', 'remove-old-pair-links-and-audit'], ['A', 'change-owner'],
      ['B', 'competing-enrollment-blocks'], ['A', 'reconcile-final-state-commit']],
    delivery: [['A', 'business-commit'], ['B', 'lose-response'],
      ['A', 'authorized-state-reconciliation-no-blind-retry']],
    recovery: [['A', 'cross-new-only-boundary'], ['B', 'compatible-new-store-recovery']],
    'non-semantic': [['A', 'guard-and-resource-lock'], ['B', 'unrelated-flag-metadata-commit'],
      ['A', 'business-commit']],
  };
  const specific = {
    'snapshot-read-outage': [['A', 'observe-current-true-with-entitlement'],
      ['A', 'stage-uncommitted-work'], ['B', 'observe-no-partial-state'],
      ['A', 'abort-transaction']],
    'cleanup-failure': [['A', 'observe-current-true-with-entitlement'],
      ['A', 'stage-uncommitted-work'], ['B', 'observe-no-partial-state'],
      ['A', 'abort-transaction']],
    'same-transaction-true-replacement': [['A', 'stage-off-then-on'],
      ['B', 'observe-no-partial-state'], ['A', 'reconcile-final-state-commit']],
    'committed-off-then-on-never-restores': [['A', 'mutation-and-revocation-commit'],
      ['B', 'enable-without-entitlement-grant-commit']],
    'move-away-and-back-no-resurrection': [['A', 'lock-old-owner-live-assignment-and-ledger'],
      ['A', 'remove-old-pair-links-and-audit'], ['A', 'change-owner'],
      ['A', 'move-away-and-revocation-commit'],
      ['B', 'later-move-back-without-enrollment-commit'], ['A', 'observe-advanced-tombstone']],
    'absent-old-owner-link-noop': [['A', 'lock-old-owner-absent-assignment-and-ledger'],
      ['A', 'verify-no-live-link-noop'], ['B', 'observe-unchanged-tombstone'],
      ['A', 'commit-without-flag-audit']],
    'existing-binding-resave': [['A', 'validate-existing-binding-exemption'],
      ['B', 'disable-rollout'], ['A', 'same-binding-metadata-commit']],
    'latest-revoked-not-older-qualification': [['A', 'preflight-read'],
      ['B', 'publish-and-revoke-newest-qualification'], ['A', 'reject-without-older-fallback']],
    'unready-or-duplicate-root-workspace': [['A', 'preflight-read'],
      ['B', 'invalidate-workspace'], ['A', 'reject-without-business-write']],
    'direct-trusted-sharing-compatible': [['A', 'direct-trusted-same-org-sharing-commit'],
      ['B', 'observe-existing-exception-without-new-api-authority']],
    'serenity-controls-migrate-without-new-policy-blocker': [
      ['A', 'baseline-all-existing-serenity-on-off-controls'],
      ['B', 'migrate-controls-and-side-effects-like-for-like']],
    'usage-does-not-invalidate': [['A', 'guard-and-resource-lock'],
      ['B', 'usage-observation-commit'], ['A', 'business-commit']],
    'capability-only-does-not-invalidate': [['A', 'guard-and-resource-lock'],
      ['B', 'capability-only-commit'], ['A', 'business-commit']],
    'unrelated-member-does-not-invalidate': [['A', 'guard-and-resource-lock'],
      ['B', 'unrelated-target-member-commit'], ['A', 'business-commit']],
    'absent-slot-reset-is-noop': [['A', 'guard-and-resource-lock'],
      ['B', 'noop-slot-reset-commit'], ['A', 'business-commit']],
    'absent-member-remove-is-noop': [['A', 'guard-and-resource-lock'],
      ['B', 'noop-member-remove-commit'], ['A', 'business-commit']],
  };
  let required = specific[race.id] ?? normal[race.category];
  if (dependencyOperations[race.id]) {
    required = [
      ['A', 'preflight-read'],
      ...dependencyOperations[race.id].actions.map((action) => ['B', action]),
      ['A', 'final-revalidate-deny-or-retry'],
    ];
  }
  expect(required, `missing schedule contract for ${race.id}`).to.be.an('array');
  const actions = race.schedule.map((step) => step.action);
  const indices = required.map(([session, action]) => {
    expect(actions, `missing required marker ${action}`).to.include(action);
    const matches = race.schedule.filter((step) => step.action === action);
    expect(matches, `duplicate marker ${action}`).to.have.length(1);
    expect(matches[0].session, `wrong session for ${action}`).to.equal(session);
    return actions.indexOf(action);
  });
  expect(race.schedule, 'unexpected extra schedule step').to.have.length(required.length);
  for (let i = 1; i < indices.length; i += 1) {
    expect(indices[i], `${required[i][1]} must follow ${required[i - 1][1]}`)
      .to.be.greaterThan(indices[i - 1]);
  }
}

function assertDeploymentOrder(order) {
  const drain = 'canary, recycle caches, drain callers/jobs/retries';
  const boundary = 'explicit new-only boundary then approved new edits';
  expect(order, `missing deployment marker ${drain}`).to.include(drain);
  expect(order, `missing deployment marker ${boundary}`).to.include(boundary);
  expect(order.indexOf(boundary)).to.be.greaterThan(order.indexOf(drain));
}

function assertEntitlementConsistency(race) {
  const committed = race.expected.configurationCommitted || race.expected.businessCommitted;
  if (race.category === 'rollback') {
    expect(committed, 'aborted work is not a confirmed commit').to.equal(false);
  } else if (race.category === 'final-state' || race.category === 'serialization') {
    expect(race.expected.configurationCommitted, 'confirmed configuration commit').to.equal(true);
  } else if (race.category === 'lifecycle') {
    expect(race.expected.businessCommitted, 'confirmed lifecycle commit').to.equal(true);
  }
  // An uncommitted attempt or unavailable lookup is not authoritative false.
  if (committed && race.finalEligibility === false) {
    expect(race.expected.entitlement, 'ineligible final state cannot retain entitlement')
      .to.equal('absent');
  }
  if (race.id === 'committed-off-then-on-never-restores'
    || race.id === 'move-away-and-back-no-resurrection') {
    expect(race.expected.entitlement, 'automatic restoration forbidden').to.equal('absent');
  }
  if (race.category === 'lifecycle') {
    const live = race.id !== 'absent-old-owner-link-noop';
    expect(race.before.slotPresent, 'declared owned assignment presence').to.equal(live);
    expect(race.after.slotPresent).to.equal(false);
    expect(BigInt(race.before.slot), 'existing durable ledger witness').to.be.greaterThan(0n);
    const delta = BigInt(race.after.slot) - BigInt(race.before.slot);
    expect(delta, 'exactly one live removal, or no-op for established absence')
      .to.equal(live ? 1n : 0n);
    expect(BigInt(race.expected.ledgerDelta), 'delta must match declared before/after')
      .to.equal(delta);
    expect(BigInt(race.expected.auditDelta), 'audit must match actual removal')
      .to.equal(delta);
  }
}

describe('LLMO-9645 database-authority contract fixtures (not SQL conformance)', () => {
  let ajv;
  let validate;
  before(() => {
    ajv = new Ajv2020({ allErrors: true, strict: true, coerceTypes: false });
    addFormats(ajv);
    ajv.addSchema(shared);
    validate = ajv.compile(schema);
  });

  it('validates closed portable inventories and cross-references offline', () => {
    [inventory, races].forEach((document) => {
      expect(validate(document), JSON.stringify(validate.errors)).to.equal(true);
    });
    assertReferences(inventory, races);
    expect(inventory.invariants).to.have.length(22);
    expect(inventory.paths).to.have.length(19);
    expect(races.cases).to.have.length(45);
    expect(new Set(races.cases.map((r) => r.id)).size).to.equal(races.cases.length);
  });

  it('records owner-mandated preservation without inventing SQL proof or other signed approvals', () => {
    expect(inventory.activationAllowed).to.equal(false);
    expect(inventory.sqlEvidence).to.equal(null);
    expect(inventory.decisions.map((d) => d.id)).to.have.members([
      'preserve-existing-serenity',
    ]);
    expect(inventory.protectedGateScope).to.deep.equal({
      serenity: 'organization_and_brand', shared_primary_sites: 'organization_only',
    });
    expect(inventory.ordinaryFlagsFullFeature).to.equal(true);
    expect(inventory.directTrustedSameOrgSharing).to.equal('preserve_existing_exception');
    inventory.decisions.forEach((decision) => {
      expect(decision.status).to.equal('decided_preserve_current_behavior');
      expect(decision.owner).to.equal('Aurelio via parent');
      expect(decision.approvalReference).to.equal(null);
    });
    expect(inventory.migrationSemantics.preserveAllExistingSerenityControls).to.equal(true);
    expect(inventory.migrationSemantics.controlMapping).to.deep.equal({
      on: 'managed_set_true',
      off: 'managed_set_false_not_reset',
      orgWriteLeavesBrandOverrides: true,
      legacyTrueDoesNotEnrollCustomer: true,
    });
    expect(inventory.migrationSemantics.fixedBusinessStateSubstitution).to.equal(false);
    expect(inventory.migrationSemantics.permanentTargetingBanApproved).to.equal(false);
    expect(inventory.parityHandoff.ticket).to.equal('LLMO-9974');
    expect(inventory.parityHandoff.blockedBy).to.deep.equal(['LLMO-9649', 'LLMO-9651']);
    expect(inventory.parityHandoff.blocks).to.deep.equal(['LLMO-9673']);
    expect(inventory.parityHandoff.productionActivation).to.equal('LLMO-9674');
    expect(inventory.parityHandoff.deployedStateVerified).to.equal(false);
    expect(inventory.parityHandoff.devParityEvidence).to.equal(null);
    expect(inventory.lockProposal.approved).to.equal(false);
    expect(inventory.lockProposal.runtimeEvidence).to.equal(null);
    const accidentalApproval = structuredClone(inventory);
    accidentalApproval.activationAllowed = true;
    expect(validate(accidentalApproval)).to.equal(false);
    const inventedEvidence = structuredClone(inventory);
    inventedEvidence.sqlEvidence = { passed: true };
    expect(validate(inventedEvidence)).to.equal(false);
    const signature = structuredClone(inventory);
    signature.decisions[0].approvalReference = 'not-an-actual-owner-decision';
    expect(validate(signature)).to.equal(false);
    const omittedControls = structuredClone(inventory);
    omittedControls.migrationSemantics.preserveAllExistingSerenityControls = false;
    expect(validate(omittedControls)).to.equal(false);
  });

  it('rejects broken references, unknown fields and lossy version numbers', () => {
    const broken = structuredClone(inventory);
    broken.paths[0].invariants = ['invented-invariant'];
    expect(() => assertReferences(broken, races)).to.throw();
    const extra = structuredClone(races);
    extra.cases[0].expected.allowLegacyFallback = true;
    expect(validate(extra)).to.equal(false);
    const numeric = structuredClone(races);
    numeric.cases[0].before.slot = 9007199254740992;
    expect(validate(numeric)).to.equal(false);
    const lossless = structuredClone(races);
    lossless.cases[0].before.slot = '9223372036854775807';
    expect(validate(lossless), JSON.stringify(validate.errors)).to.equal(true);
    const overloaded = structuredClone(races);
    overloaded.cases[0].before.present = false;
    delete overloaded.cases[0].before.slotPresent;
    delete overloaded.cases[0].before.memberPresent;
    expect(validate(overloaded)).to.equal(false);
    ['slotPresent', 'memberPresent'].forEach((presence) => {
      const missing = structuredClone(races);
      delete missing.cases[0].before[presence];
      expect(validate(missing), presence).to.equal(false);
    });
  });

  it('covers every semantic mutation and keeps nonsemantic changes distinct', () => {
    inventory.semanticMutations.forEach((mutation) => {
      expect(races.cases.some((c) => c.id === `admission-race-${mutation}`)).to.equal(true);
    });
    expect(races.cases.filter((race) => race.category === 'dependency').map((race) => race.id))
      .to.have.members(Object.keys(dependencyOperations));
    inventory.conditionalDependencySchedules.forEach((id) => {
      expect(races.cases.find((c) => c.id === id).requiresPolicyDecision).to.equal(false);
    });
    expect(inventory.nonSemanticMutations).to.have.members([
      'usage', 'description-owner-metadata', 'capability-only', 'unrelated-target-member',
    ]);
    expect(inventory.dependencyFamilies).to.include.members([
      'name-generation-binding', 'positive-negative-group-member',
      'managed-org-presence-version', 'managed-brand-presence-version',
      'active-choice-scope-presence-version', 'required-flag-prefix-write-policy',
      'qualification-latest-revocation', 'exact-owner-census',
    ]);
    assertDeploymentOrder(inventory.deploymentOrder);
    expect(inventory.sourceScan.literalLegacyFlagReaders).to.have.members([
      'public._brand24_serenity_on', 'public._validate_brand_primary_binding',
      'public.rpc_org_move_preview', 'public.wrpc_move_brandalf_org',
    ]);
  });

  races.cases.forEach((race) => {
    it(`pins two-session fixture: ${race.id}`, () => {
      expect(ajv.getSchema(`${schema.$id}#/$defs/race`)(race)).to.equal(true);
      expect(new Set(race.schedule.map((step) => step.session)).size).to.equal(2);
      expect(race.requiresPolicyDecision).to.equal(false);
      expect(race.expected.legacyRead).to.equal(false);
      const actions = race.schedule.map((step) => step.action);
      assertScheduleOrder(race);
      assertEntitlementConsistency(race);
      assertDependencyWitness(race);
      assertPersistedWitness(race);
      const changed = Object.keys(race.before).filter((key) => (
        JSON.stringify(race.before[key]) !== JSON.stringify(race.after[key])
      ));
      if (race.category === 'dependency') {
        expect(changed).not.to.be.empty;
        expect(race.expected.outcome).to.equal('revalidate');
        expect(race.expected.businessCommitted).to.equal(false);
      } else if (race.category === 'serialization') {
        expect(race.expected.entitlement).to.equal('absent');
      } else if (race.category === 'rollback') {
        expect(race.expected.businessCommitted).to.equal(false);
        expect(race.expected.configurationCommitted).to.equal(false);
        expect(race.expected.ledgerDelta).to.equal(0);
        expect(race.expected.auditDelta).to.equal(0);
        expect(race.expected.entitlement)
          .to.equal(race.finalEligibility === true ? 'present' : 'unchanged');
        expect(actions.at(-1)).to.equal('abort-transaction');
      } else if (race.category === 'lifecycle') {
        expect(race.expected.auditDelta).to.equal(race.expected.ledgerDelta);
        expect(actions.some((action) => /copy-enrollment|set-brand-null/.test(action))).to.equal(false);
      } else if (race.category === 'qualification') {
        expect(changed).not.to.be.empty;
        expect(race.expected.outcome).to.equal('deny');
        expect(race.expected.businessCommitted).to.equal(false);
      } else if (race.category === 'delivery') {
        expect(race.expected.outcome).to.equal('unknown');
        expect(race.expected.businessCommitted).to.equal(true);
        expect(actions.at(-1)).to.equal('authorized-state-reconciliation-no-blind-retry');
      } else if (race.category === 'non-semantic' || race.category === 'compatibility') {
        expect(changed).to.be.empty;
        expect(race.expected.outcome).to.equal('preserve');
        assertNonInvalidatingWitness(race);
      }
    });
  });

  Object.entries(dependencyOperations).forEach(([id, operation]) => {
    it(`requires the named native dependency, not an unrelated change: ${id}`, () => {
      const race = races.cases.find((r) => r.id === id);
      const unchanged = structuredClone(race);
      unchanged.after = structuredClone(unchanged.before);
      expect(() => assertDependencyWitness(unchanged)).to.throw('named dependency');
      const unrelated = structuredClone(unchanged);
      const other = operation.field === 'brandCas' ? 'workspace' : 'brandCas';
      unrelated.after[other] = 'unrelated-change';
      expect(() => assertDependencyWitness(unrelated)).to.throw('named dependency');
      if (['definition', 'slot', 'member'].includes(operation.field)) {
        const backwards = structuredClone(race);
        backwards.before[operation.field] = '10';
        backwards.after[operation.field] = '9';
        expect(() => assertDependencyWitness(backwards)).to.throw('must be monotonic');
      }
    });
    if (operation.from) {
      it(`rejects contradictory native presence or version advances: ${id}`, () => {
        const race = races.cases.find((r) => r.id === id);
        const { field } = operation;
        const presence = `${field}Present`;
        ['before', 'after'].forEach((phase) => {
          const contradictory = structuredClone(race);
          contradictory[phase][presence] = !contradictory[phase][presence];
          expect(() => assertDependencyWitness(contradictory)).to.throw('native presence');
        });
        const wrongAdvance = structuredClone(race);
        wrongAdvance.after[field] = String(BigInt(race.after[field]) + 1n);
        expect(() => assertDependencyWitness(wrongAdvance)).to.throw('ending version');
        const absentReset = structuredClone(race);
        absentReset.before[field] = '0';
        absentReset.after[field] = '1';
        absentReset.before[presence] = false;
        absentReset.after[presence] = false;
        expect(() => assertDependencyWitness(absentReset)).to.throw();
        const other = field === 'slot' ? 'member' : 'slot';
        const conflated = structuredClone(race);
        conflated.after[`${other}Present`] = !conflated.before[`${other}Present`];
        expect(() => assertDependencyWitness(conflated)).to.throw('unrelated witness');
        if (operation.actions.length === 2) {
          const oneAdvance = structuredClone(race);
          oneAdvance.after[field] = '1';
          expect(() => assertDependencyWitness(oneAdvance)).to.throw('ending version');
        }
      });
    }
  });

  it('accepts coupled owner/CAS changes without inventing opaque-CAS monotonicity', () => {
    const race = races.cases.find((r) => r.id === 'admission-race-owner-move');
    expect(race.after.brandCas).to.equal('cas-2');
    expect(() => assertDependencyWitness(race)).not.to.throw();
    const sameCas = structuredClone(race);
    sameCas.after.brandCas = sameCas.before.brandCas;
    expect(() => assertDependencyWitness(sameCas)).not.to.throw();
    const opaqueCas = structuredClone(race);
    opaqueCas.after.brandCas = 'opaque-not-an-ordered-version';
    expect(() => assertDependencyWitness(opaqueCas)).not.to.throw();
    opaqueCas.after.owner = opaqueCas.before.owner;
    expect(() => assertDependencyWitness(opaqueCas)).to.throw('named dependency owner');
  });

  races.cases.filter((race) => race.category === 'rollback').forEach((race) => {
    it(`rejects every leaked persisted witness field after rollback: ${race.id}`, () => {
      expect(() => assertPersistedWitness(race)).not.to.throw();
      Object.keys(race.after).forEach((key) => {
        const mutant = structuredClone(race);
        const value = mutant.after[key];
        if (typeof value === 'boolean') {
          mutant.after[key] = !value;
        } else if (Array.isArray(value)) {
          mutant.after[key] = [...value, 'brand-B'];
        } else if (['definition', 'slot', 'member'].includes(key)) {
          mutant.after[key] = String(BigInt(value) + 1n);
        } else if (key === 'generation') {
          mutant.after[key] = '22222222-2222-4222-8222-222222222222';
        } else {
          mutant.after[key] = `${value}-changed`;
        }
        expect(() => assertPersistedWitness(mutant), key).to.throw('preserve persisted witness');
      });
    });
  });

  races.cases.filter((race) => race.category === 'lifecycle').forEach((race) => {
    it(`requires the declared destination/return/no-op owner witness: ${race.id}`, () => {
      expect(() => assertPersistedWitness(race)).not.to.throw();
      const owner = structuredClone(race);
      owner.after.owner = race.after.owner === 'org-A' ? 'org-B' : 'org-A';
      expect(() => assertPersistedWitness(owner)).to.throw('scheduled final owner');
      const originalOwner = structuredClone(race);
      originalOwner.before.owner = 'org-B';
      expect(() => assertPersistedWitness(originalOwner)).to.throw('illustrative original owner');
      const cas = structuredClone(race);
      cas.after.brandCas = 'not-the-declared-illustrative-cas';
      expect(() => assertPersistedWitness(cas)).to.throw('illustrative move CAS witness');
    });
  });

  [
    ['latest-revoked-not-older-qualification', 'qualification'],
    ['unready-or-duplicate-root-workspace', 'workspace'],
  ].forEach(([id, field]) => {
    it(`rejects an unrelated change in place of named qualification invalidation: ${id}`, () => {
      const race = races.cases.find((r) => r.id === id);
      expect(() => assertPersistedWitness(race)).not.to.throw();
      const unrelated = structuredClone(race);
      unrelated.after[field] = unrelated.before[field];
      unrelated.after.brandCas = 'cas-2';
      expect(() => assertPersistedWitness(unrelated)).to.throw('named qualification dependency');
      const wrongState = structuredClone(race);
      wrongState.after[field] = 'different-but-not-the-scheduled-invalid-state';
      expect(() => assertPersistedWitness(wrongState)).to.throw('scheduled qualification invalidation');
    });
  });

  races.cases.filter((race) => race.category === 'non-semantic').forEach((race) => {
    it(`preserves dependency identity without false invalidation: ${race.id}`, () => {
      expect(() => assertNonInvalidatingWitness(race)).not.to.throw();
      const changed = structuredClone(race);
      changed.after.slot = String(BigInt(changed.before.slot) + 1n);
      expect(() => assertNonInvalidatingWitness(changed)).to.throw('exact dependency identity');
      const audit = structuredClone(race);
      audit.expected.auditDelta = 1;
      expect(() => assertNonInvalidatingWitness(audit)).to.throw('no semantic audit');
    });
  });

  [
    ['absent-slot-reset-is-noop', 'slot'],
    ['absent-member-remove-is-noop', 'member'],
  ].forEach(([id, field]) => {
    it(`accepts absent tombstone no-ops without manufacturing an advance: ${id}`, () => {
      const race = races.cases.find((r) => r.id === id);
      // Both never-written and previously-removed absence are real no-ops.
      ['0', '2'].forEach((version) => {
        const noop = structuredClone(race);
        noop.before[field] = version;
        noop.after[field] = version;
        expect(() => assertNonInvalidatingWitness(noop)).not.to.throw();
        const live = structuredClone(noop);
        live.before[`${field}Present`] = true;
        live.after[`${field}Present`] = true;
        expect(() => assertNonInvalidatingWitness(live)).to.throw('established absence');
        const advanced = structuredClone(noop);
        advanced.after[field] = String(BigInt(version) + 1n);
        advanced.expected.ledgerDelta = 1;
        advanced.expected.auditDelta = 1;
        expect(() => assertNonInvalidatingWitness(advanced)).to.throw('exact dependency identity');
      });
    });
  });

  races.cases.forEach((race) => {
    it(`rejects missing/reversed/wrong-session schedule mutations: ${race.id}`, () => {
      race.schedule.forEach((step, index) => {
        const missing = structuredClone(race);
        missing.schedule.splice(index, 1);
        expect(() => assertScheduleOrder(missing)).to.throw('missing required marker');
        const wrongSession = structuredClone(race);
        wrongSession.schedule[index].session = step.session === 'A' ? 'B' : 'A';
        expect(() => assertScheduleOrder(wrongSession)).to.throw('wrong session');
      });
      const reversed = structuredClone(race);
      reversed.schedule.reverse();
      expect(() => assertScheduleOrder(reversed)).to.throw('must follow');
    });
  });

  it('rejects missing/reversed deployment prerequisites', () => {
    const drain = 'canary, recycle caches, drain callers/jobs/retries';
    const boundary = 'explicit new-only boundary then approved new edits';
    [drain, boundary].forEach((marker) => {
      expect(() => assertDeploymentOrder(inventory.deploymentOrder.filter((s) => s !== marker)))
        .to.throw('missing deployment marker');
    });
    expect(() => assertDeploymentOrder([boundary, drain])).to.throw();
  });

  it('rejects retained ineligible state, auto-restore and duplicate cleanup witnesses', () => {
    const find = (id) => structuredClone(races.cases.find((r) => r.id === id));
    const ineligible = find('same-transaction-true-replacement');
    ineligible.finalEligibility = false;
    expect(() => assertEntitlementConsistency(ineligible)).to.throw('ineligible final state');
    const restored = find('committed-off-then-on-never-restores');
    restored.expected.entitlement = 'present';
    expect(() => assertEntitlementConsistency(restored)).to.throw('automatic restoration');
    const doubleCleanup = find('move-away-and-back-no-resurrection');
    doubleCleanup.expected.ledgerDelta = 2;
    doubleCleanup.expected.auditDelta = 2;
    expect(() => assertEntitlementConsistency(doubleCleanup)).to.throw('delta must match');
    const doubleAdvance = find('move-away-and-back-no-resurrection');
    doubleAdvance.after.slot = '3';
    doubleAdvance.expected.ledgerDelta = 2;
    doubleAdvance.expected.auditDelta = 2;
    expect(() => assertEntitlementConsistency(doubleAdvance)).to.throw('exactly one live removal');
    const falseLive = find('move-to-ineligible-owner');
    falseLive.before.slotPresent = false;
    expect(() => assertEntitlementConsistency(falseLive)).to.throw('owned assignment presence');
    const noopAdvance = find('absent-old-owner-link-noop');
    noopAdvance.after.slot = '3';
    noopAdvance.expected.ledgerDelta = 1;
    noopAdvance.expected.auditDelta = 1;
    expect(() => assertEntitlementConsistency(noopAdvance)).to.throw('no-op');
  });

  it('does not turn a failed or rolled-back eligibility attempt into a committed revoke', () => {
    ['snapshot-read-outage', 'cleanup-failure'].forEach((id) => {
      const current = structuredClone(races.cases.find((r) => r.id === id));
      expect(current.expected.businessCommitted).to.equal(false);
      expect(current.expected.configurationCommitted).to.equal(false);
      expect(current.finalEligibility).to.equal(true);
      expect(current.expected.entitlement).to.equal('present');
      expect(() => assertEntitlementConsistency(current)).not.to.throw();
      const uncommittedFalse = structuredClone(current);
      uncommittedFalse.finalEligibility = false;
      expect(() => assertEntitlementConsistency(uncommittedFalse)).not.to.throw();
    });
  });

  [
    ['locked-grant-versus-disable', 'competing-writer-blocks'],
    ['locked-grant-versus-disable', 'business-commit'],
    ['locked-grant-versus-disable', 'mutation-and-revocation-commit'],
    ['move-to-ineligible-owner', 'remove-old-pair-links-and-audit'],
    ['move-to-ineligible-owner', 'change-owner'],
  ].forEach(([id, marker]) => {
    it(`rejects schedule ${id} with missing required marker ${marker}`, () => {
      const mutant = structuredClone(races.cases.find((race) => race.id === id));
      mutant.schedule = mutant.schedule.filter((step) => step.action !== marker);
      expect(() => assertScheduleOrder(mutant)).to.throw(`missing required marker ${marker}`);
    });
  });

  races.migrationParity.forEach((parity) => {
    it(`preserves current managed-Boolean migration parity: ${parity.id}`, () => {
      expect(ajv.getSchema(`${schema.$id}#/$defs/migrationParity`)(parity)).to.equal(true);
      const brandId = inventory.resourceBindings['brand-A'];
      const orgRow = parity.orgValue === null ? null : {
        flag_value: parity.orgValue,
        ...(parity.historicalOrgOnly ? {} : { brand_id: null }),
      };
      const brandRow = parity.brandValue === null ? null
        : { brand_id: brandId, flag_value: parity.brandValue };
      const scopes = {
        orgRow,
        brandRows: new Map(brandRow ? [[brandId, brandRow]] : []),
      };
      if (parity.gate === 'shared_primary_sites') {
        expect(parity.scope).to.equal('organization');
      }
      if (parity.historicalOrgOnly) {
        expect(brandRow).to.equal(null);
        if (orgRow) {
          expect(orgRow).not.to.have.property('brand_id');
        }
      }
      const actual = resolveFlagRowForBrand(scopes, parity.scope === 'brand' ? brandId : undefined);
      assertObservedParity(parity, scopes, actual, brandId);
      if (actual?.flag_value === false) {
        expect(() => assertObservedParity(parity, scopes, null, brandId))
          .to.throw('actual governing row identity');
      }
      const hasBrand = parity.scope === 'brand' && parity.brandValue !== null;
      const mappedNewValue = hasBrand ? parity.brandValue : (parity.orgValue ?? false);
      expect(mappedNewValue).to.equal(parity.expectedValue);
    });
  });

  it('preserves deferred final-state revocation, no auto-restore and destination-only decisions', () => {
    const find = (id) => races.cases.find((c) => c.id === id);
    expect(find('same-transaction-true-replacement').finalEligibility).to.equal(true);
    expect(find('committed-off-then-on-never-restores').finalEligibility).to.equal(true);
    expect(find('move-to-eligible-owner').finalEligibility).to.equal(true);
    expect(find('move-to-ineligible-owner').finalEligibility).to.equal(false);
    expect(find('same-transaction-true-replacement').expected.entitlement).to.equal('present');
    expect(find('committed-off-then-on-never-restores').expected.entitlement).to.equal('absent');
    expect(find('move-to-eligible-owner').expected.entitlement).to.equal('present');
    expect(find('move-to-ineligible-owner').expected.entitlement).to.equal('absent');
    expect(find('move-away-and-back-no-resurrection').expected.entitlement).to.equal('absent');
  });
});
