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
import YAML from 'yaml';

// Contract conformance only: these models are NOT the future evaluator, HTTP
// authorization layer or MDS transaction/grant/concurrency implementation.
const read = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const schemas = read('../../docs/feature-flag-service/contracts/v1/schemas.json');
const rpc = read('../../docs/feature-flag-service/contracts/v1/rpc.json');
const { families } = read('../../docs/feature-flag-service/contracts/v1/rpc-families.json');
const cases = read('../fixtures/feature-flag-service/v1/schema-cases.json');
const wire = read('../fixtures/feature-flag-service/v1/evaluation.json');
const vectors = read('../fixtures/feature-flag-service/v1/semantics.json');
const inputs = read('../../docs/feature-flag-service/contracts/v1/deployment-inputs.json');
const textDomains = read('../../docs/feature-flag-service/contracts/v1/text-domains.json');
const httpErrors = read('../../docs/feature-flag-service/contracts/v1/http-errors.json');
const spec = YAML.parse(readFileSync(new URL('../../docs/openapi/feature-flag-service.yaml', import.meta.url), 'utf8'));
const operations = Object.entries(spec.paths).flatMap(([path, item]) => Object.entries(item)
  .filter(([method]) => ['get', 'post', 'put', 'patch', 'delete'].includes(method))
  .map(([method, operation]) => ({ path, method, operation })));
// Keep portable frozen-v1 vectors unchanged; assert the approved management
// history extension independently rather than deriving expected routes from the spec.
const currentHttpRoutes = [...vectors.httpRoutes, {
  path: '/feature-flags/id/{flagId}/history',
  method: 'get',
  operationId: 'listFlagIdHistoryV1',
}];

function assertAuthenticated(operation, document = spec) {
  const security = operation.security ?? document.security;
  expect(security).to.be.an('array').that.is.not.empty;
  security.forEach((requirement) => {
    expect(requirement).to.be.an('object');
    expect(Object.keys(requirement)).not.to.be.empty;
    Object.entries(requirement).forEach(([name, scopes]) => {
      expect(document.components.securitySchemes).to.have.property(name);
      expect(scopes).to.be.an('array');
    });
  });
}

// Resolve the actual file component too, not just a matching fragment in an
// unrelated file. These public schema refs are local/offline by construction.
function resolveHttpSchema(value) {
  if (Array.isArray(value)) {
    return value.map(resolveHttpSchema);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => {
      if (key === '$ref') {
        const prefix = '../feature-flag-service/contracts/v1/schemas.json#/';
        expect(child).to.match(new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
        return [key, `${schemas.$id}#/${child.slice(prefix.length)}`];
      }
      return [key, resolveHttpSchema(child)];
    }));
  }
  return value;
}

function canonical(value) {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => {
      const v = value[key];
      return [key, ['organizationId', 'brandId', 'siteId', 'flagId', 'groupId', 'prefixId'].includes(key)
        && typeof v === 'string' ? v.toLowerCase() : canonical(v)];
    }));
  }
  return value;
}

const same = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));

// A deliberately small executable reading of the precedence table. Tests using
// it establish fixture consistency, not conformance of any future runtime.
function decide(input) {
  const {
    definition: flag, context, managed, choices, groups,
  } = input;
  if (flag.disabled) {
    return { value: flag.disabledValue, reason: 'DISABLED' };
  }
  if (context.brandId && Object.hasOwn(managed, 'brand')) {
    return { value: managed.brand, reason: 'MANAGED_BRAND' };
  }
  if (context.organizationId && Object.hasOwn(managed, 'organization')) {
    return { value: managed.organization, reason: 'MANAGED_ORGANIZATION' };
  }
  const scope = flag.selfService?.scope;
  if (scope && context.organizationId && (scope !== 'brand' || context.brandId)
      && Object.hasOwn(choices, scope)) {
    return { value: choices[scope], reason: 'SELF_SERVICE' };
  }
  let unavailable = false;
  const matches = (condition) => {
    if (condition.op === 'inGroup') {
      const group = groups[condition.groupId];
      if (!group) {
        unavailable = true;
        return false;
      }
      if (!context.organizationId || (group.kind === 'brand' && !context.brandId)) {
        return false;
      }
      return group.present;
    }
    if (!Object.hasOwn(context, condition.attribute)) {
      return false;
    }
    return condition.op === 'eq'
      ? context[condition.attribute] === condition.value
      : condition.values.includes(context[condition.attribute]);
  };
  const rule = flag.rules.find((candidate) => candidate.conditions.every(matches));
  if (unavailable) {
    return { error: 'GROUP_UNAVAILABLE' };
  }
  return rule ? { value: rule.value, reason: 'RULE' } : { value: flag.defaultValue, reason: 'DEFAULT' };
}

function conditional(input) {
  if (!input.authorized) {
    return 'request_error';
  }
  if (!input.current) {
    return 'error';
  }
  const { known: baseline } = input;
  if (!baseline || !same(input.context, baseline.context)) {
    return 'ok';
  }
  if (!same(input.current, baseline.result)) {
    return 'ok';
  }
  return input.hasBaseline ? 'unchanged' : 'recover_unconditional';
}

function writeOutcome(input) {
  if (input.flagId !== input.currentFlagId) {
    return 'GENERATION_CHANGED';
  }
  if (input.parentRevision && input.parentRevision !== input.currentParentRevision) {
    return 'PARENT_CHANGED';
  }
  if (input.policyVersion !== input.currentPolicyVersion
      || (input.policySource === 'prefix' && input.prefixVersion !== input.currentPrefixVersion)) {
    return 'POLICY_CHANGED';
  }
  if (input.receiptConflict) {
    return 'IMPORT_CONFLICT';
  }
  if (input.matchingReceipt && input.receiptStateUnchanged) {
    return 'resumed';
  }
  if (input.matchingReceipt) {
    return 'IMPORT_CONFLICT';
  }
  if (input.createOnly ? input.everPresent : input.etag !== input.currentEtag) {
    return 'CONDITION_FAILED';
  }
  return input.sameValue ? 'noop' : 'ok';
}

function authorize(input) {
  if (input.authorizationUnavailable) {
    return 'unavailable';
  }
  if (!input.authenticated || !input.supportedIdentity) {
    return 'deny';
  }
  if (input.operation === 'management') {
    return input.verifiedSitesInternal ? 'allow' : 'deny';
  }
  if (input.operation === 'technical_mutation') {
    return input.approvedNarrowMutationGrant ? 'allow' : 'deny';
  }
  if (!input.validRelationships) {
    return 'deny';
  }
  if (input.operation === 'evaluate') {
    return input.allTargetEvaluationGrant || input.targetAccess ? 'allow' : 'deny';
  }
  if (input.operation === 'customer_write') {
    return input.targetAccess && input.boolean && input.activeScope
      && input.mappingApproved && input.effectiveCapability ? 'allow' : 'deny';
  }
  return 'deny';
}

describe('Feature flag service v1 contract artifacts (not runtime conformance)', () => {
  let ajv;
  before(() => {
    ajv = new Ajv2020({
      allErrors: true,
      strict: true,
      strictTypes: false,
      strictRequired: false,
      coerceTypes: false,
      strictNumbers: true,
    });
    addFormats(ajv);
    ajv.addSchema(schemas);
    ajv.addSchema(rpc);
  });

  it('compiles every public and RPC schema without remote resolution', () => {
    [schemas, rpc].forEach((document) => {
      Object.keys(document.$defs).forEach((name) => {
        expect(ajv.getSchema(`${document.$id}#/$defs/${name}`), name).to.be.a('function');
      });
    });
  });

  cases.cases.forEach((fixture) => {
    it(`validates portable example: ${fixture.id}`, () => {
      const document = fixture.document === 'rpc' ? rpc : schemas;
      const validate = ajv.getSchema(`${document.$id}#/$defs/${fixture.schema}`);
      const hasRawJson = Object.hasOwn(fixture, 'rawJson');
      expect(hasRawJson).not.to.equal(Object.hasOwn(fixture, 'value'));
      // rawJson preserves legal JSON tokens such as 1e309 for JS/Python readers;
      // serializing their already-parsed JS Infinity would test null instead.
      const value = hasRawJson ? JSON.parse(fixture.rawJson) : fixture.value;
      const before = structuredClone(value);
      expect(validate(value), JSON.stringify(validate.errors)).to.equal(fixture.valid);
      if (fixture.expectedError) {
        const expected = fixture.expectedError;
        const matchingError = validate.errors.some((error) => error.keyword === expected.keyword
          && error.instancePath === expected.instancePath
          && (!expected.missingProperty
            || error.params.missingProperty === expected.missingProperty));
        expect(matchingError, `${fixture.id}: ${JSON.stringify(validate.errors)}`).to.equal(true);
      }
      expect(value).to.deep.equal(before);
    });
  });

  it('uses shared portable double bounds without relying on strictNumbers', () => {
    const numberSchemas = [];
    const visit = (node) => {
      if (node && typeof node === 'object') {
        if (node.type === 'number') {
          numberSchemas.push(node);
        }
        Object.values(node).forEach(visit);
      }
    };
    visit(schemas);
    expect(numberSchemas).to.deep.equal([schemas.$defs.DoubleValue]);
    expect(schemas.$defs.DoubleValue.minimum).to.equal(-Number.MAX_VALUE);
    expect(schemas.$defs.DoubleValue.maximum).to.equal(Number.MAX_VALUE);
    const portable = new Ajv2020({
      strict: true, strictTypes: false, strictRequired: false, strictNumbers: false,
    });
    addFormats(portable);
    portable.addSchema(schemas);
    portable.addSchema(rpc);
    const rawCases = cases.cases.filter((fixture) => Object.hasOwn(fixture, 'rawJson'));
    expect(rawCases.length).to.be.greaterThan(30);
    rawCases.forEach((fixture) => {
      const document = fixture.document === 'rpc' ? rpc : schemas;
      const validate = portable.getSchema(`${document.$id}#/$defs/${fixture.schema}`);
      expect(validate(JSON.parse(fixture.rawJson)), fixture.id).to.equal(fixture.valid);
    });
    ['1e309', '-1e309'].forEach((rawJson) => {
      expect(JSON.parse(rawJson)).not.to.equal(null);
      expect(Number.isFinite(JSON.parse(rawJson))).to.equal(false);
    });
  });

  it('covers every freeform text schema with the shared decoded-NUL restriction', () => {
    const pointer = (key) => key.replaceAll('~', '~0').replaceAll('/', '~1');
    [schemas, rpc].forEach((document) => {
      const actual = [];
      const visit = (node, path = '') => {
        if (!node || typeof node !== 'object') {
          return;
        }
        if (node.type === 'string' && node !== schemas.$defs.PostgresText
          && !['enum', 'const', 'pattern', 'format'].some((key) => Object.hasOwn(node, key))) {
          expect(node.$ref, path).to.match(/#\/\$defs\/PostgresText$/);
          actual.push(path);
          const validate = ajv.compile({
            $ref: `${document.$id}#${path}`,
          });
          expect(validate('before\u0000after'), path).to.equal(false);
          expect(validate('é😀\u0001\\u0000'), path).to.equal(true);
        }
        Object.entries(node).forEach(([key, child]) => visit(child, `${path}/${pointer(key)}`));
      };
      visit(document);
      expect(actual).to.have.members(textDomains.schemaLocations[document === schemas ? 'schemas' : 'rpc']);
    });
    expect(textDomains.decodedRejectedCodePoints).to.deep.equal(['U+0000']);
    expect(textDomains.semantics.stripReplaceBase64OrCodec).to.equal(false);
    operations.forEach(({ operation }) => {
      (operation.parameters ?? []).filter((p) => p.schema?.type === 'string'
        && !['enum', 'const', 'pattern', 'format'].some((key) => Object.hasOwn(p.schema, key)))
        .forEach((parameter) => {
          expect(parameter.schema.$ref).to.match(/\/PostgresText$/);
          const validate = ajv.compile(resolveHttpSchema(parameter.schema));
          expect(validate('bad\u0000text')).to.equal(false);
          expect(validate('Unicode😀\t\\u0000')).to.equal(true);
        });
    });
  });

  it('keeps developer storage encapsulation separate from real public API authorization', () => {
    expect(inputs.storagePrinciple.boundary).to.equal('developer_encapsulation');
    expect(inputs.storagePrinciple.publicApiAuthorizationRequired).to.equal(true);
    expect(inputs.storagePrinciple.additionalPostgrestServiceRequired).to.equal(false);
    expect(inputs.storagePrinciple.isolatedIssuerOrSignerGatewayRequired).to.equal(false);
    const storage = inputs.items.find((item) => item.id === 'storage-encapsulation');
    expect(storage.externalApproval).to.equal(false);
    expect(storage.status).to.equal('engineering_baseline');
    expect(vectors.storageEncapsulation.apiTenantOperatorAuthorizationRequired).to.equal(true);
    expect(vectors.authorization.every((v) => v.input.operation !== 'storage')).to.equal(true);
    Object.values(inputs.environmentInputs).forEach((environment) => {
      expect(environment).not.to.have.property('storageIdentityApproval');
      expect(environment).not.to.have.property('storageIssuerSigningRoleBindingReference');
      ['approvedTokenIssuer', 'apiAudience', 'sitesInternalImmutableImsOrgId',
        'sitesInternalMembershipAuthority', 'dynamicScopeMappingApproval'].forEach((key) => {
        expect(environment).to.have.property(key, null);
      });
      expect(environment.enabled).to.equal(false);
    });
  });

  it('rejects non-JSON finite-double and unsafe-number boundaries', () => {
    const validate = ajv.getSchema(`${schemas.$id}#/$defs/TypedValue`);
    [NaN, Infinity, -Infinity].forEach((value) => {
      expect(validate({ type: 'double', value })).to.equal(false);
    });
    expect(validate({ type: 'int', value: Number.MAX_SAFE_INTEGER + 1 })).to.equal(false);
    expect(validate({ type: 'uint', value: -1 })).to.equal(false);
  });

  it('pins exact context fields, original wire names and non-leaking response variants', () => {
    expect(Object.keys(schemas.$defs.FlagContext.properties)).to.have.members([
      'organizationId', 'resourceImsOrgId', 'viewerImsOrgId', 'brandId', 'siteId',
      'siteBaseUrl', 'userKey', 'entitlementId', 'productCode', 'tier', 'applicationEnvironment',
    ]);
    expect(Object.keys(schemas.$defs.Selection.properties)).to.have.members(['name', 'expectedType']);
    expect(schemas.$defs.EvaluateRequest.properties).to.have.property('known');
    expect(schemas.$defs.Known.required).to.have.members(['context', 'results']);
    expect(schemas.$defs.EvaluationRevision.type).to.equal('object');
    expect(schemas.$defs.UnchangedResult.properties).not.to.have.property('value');
    expect(schemas.$defs.ResultError.properties).not.to.have.property('value');
    ['actor', 'targets', 'members', 'policyBasis', 'etag'].forEach((field) => {
      expect(schemas.$defs.OkResult.properties).not.to.have.property(field);
    });
  });

  it('has a complete strict request/response example for every versioned RPC', () => {
    Object.entries(families).forEach(([name, family]) => {
      ['request', 'response'].forEach((part) => {
        expect(cases.cases.some((c) => c.schema === family[part] && c.valid), `${name}/${part}`).to.equal(true);
      });
      expect(family.host).to.equal('data-svc.internal');
      expect(family.path).to.equal(`/rpc/${name}`);
      const request = rpc.$defs[family.request];
      expect(request.additionalProperties).to.equal(false);
      expect(request.properties.p_request.additionalProperties).to.equal(false);
      const fixture = cases.cases.find((c) => c.schema === family.request && c.valid);
      const validate = ajv.getSchema(`${rpc.$id}#/$defs/${family.request}`);
      const arbitrarySql = structuredClone(fixture.value);
      arbitrarySql.p_request.sql = 'SELECT forbidden_arbitrary_sql';
      expect(validate(arbitrarySql), `${name} rejects arbitrary SQL arguments`).to.equal(false);
      const unversioned = structuredClone(fixture.value);
      delete unversioned.p_request.contractVersion;
      expect(validate(unversioned), `${name} requires its version`).to.equal(false);
    });
  });

  it('rejects reset-as-create, stale-style definition create conditions and unreceipted resume', () => {
    const example = (name) => structuredClone(cases.cases.find((c) => c.id === name).value);
    const edit = example('wrpc_fflags_edit_definition-request');
    edit.p_request.condition = { kind: 'create_only' };
    expect(ajv.getSchema(`${rpc.$id}#/$defs/wrpc_fflags_edit_definitionRequest`)(edit))
      .to.equal(false);
    const reset = example('wrpc_fflags_write_managed-request');
    reset.p_request.command = { reset: true };
    expect(ajv.getSchema(`${rpc.$id}#/$defs/wrpc_fflags_write_managedRequest`)(reset))
      .to.equal(false);
    const noParent = example('wrpc_fflags_write_managed-request');
    delete noParent.p_request.migration.parent;
    expect(ajv.getSchema(`${rpc.$id}#/$defs/wrpc_fflags_write_managedRequest`)(noParent))
      .to.equal(false);
    const resumed = example('wrpc_fflags_create_definition-response');
    resumed.status = 'resumed';
    expect(ajv.getSchema(`${rpc.$id}#/$defs/wrpc_fflags_create_definitionResponse`)(resumed))
      .to.equal(false);
  });

  it('provides governing-source times for every current rule in snapshot definitions', () => {
    const snapshot = cases.cases.find((c) => c.id === 'rpc_fflags_snapshot-response').value;
    snapshot.flags.forEach(({ definition }) => {
      expect(Object.keys(definition.sourceChangedAt.rules))
        .to.have.members(definition.rules.map((rule) => rule.id));
    });
    const inspection = cases.cases.find((c) => c.id === 'scope-inspection').value;
    const etags = [inspection.organization, inspection.brand]
      .flatMap((scope) => [scope.managed.etag, scope.selfService.etag]);
    expect(new Set(etags).size).to.equal(4);
  });

  it('shares compact typed definitions and rejects management metadata in service-only snapshots', () => {
    ['CreateDefinition', 'Definition', 'EvaluationDefinition'].forEach((name) => {
      expect(schemas.$defs[name].allOf).to.deep.equal([
        { $ref: '#/$defs/DefinitionValueConstraints' },
      ]);
    });
    expect(schemas.$defs.DefinitionValueConstraints.allOf).to.have.length(5);
    expect(rpc.$defs.SnapshotFlag.properties.definition.$ref).to.match(/\/EvaluationDefinition$/);
    expect(schemas.$defs.EvaluationDefinition.required).to.have.members([
      'flagId', 'name', 'type', 'disabled', 'disabledValue', 'defaultValue',
      'rules', 'evaluationVersion', 'sourceChangedAt',
    ]);
    ['owner', 'description', 'prefixId', 'createdAt', 'lastUpdatedAt', 'evaluationChangedAt',
      'editVersion', 'writePolicyVersion', 'etag', 'lastRequestedAt'].forEach((key) => {
      expect(schemas.$defs.EvaluationDefinition.properties).not.to.have.property(key);
      expect(schemas.$defs.Definition.properties).to.have.property(key);
    });
    expect(schemas.$defs.EvaluationDefinition.properties.selfService.properties)
      .to.have.keys('scope');
    const kinds = cases.cases.filter((c) => /^compact-snapshot-/.test(c.id));
    expect(kinds.map((c) => c.value.definition.type)).to.have.members(schemas.$defs.Type.enum);
    expect(schemas.$defs.ResultError.properties.code.enum).to.deep.equal([
      'FLAG_NOT_FOUND', 'TYPE_MISMATCH', 'INVALID_CONFIGURATION', 'GROUP_UNAVAILABLE',
    ]);
    expect(schemas.$defs.PostWriteEvaluationError.properties).to.have.keys('status', 'code');
  });

  it('pins exact-context own-write/no-op/reset fixture obligations without claiming SQL conformance', () => {
    expect(vectors.choiceWriteSnapshots).to.have.length(8);
    vectors.choiceWriteSnapshots.forEach((v) => {
      const request = cases.cases.find((c) => c.id === v.requestFixture).value.p_request;
      const response = cases.cases.find((c) => c.id === v.responseFixture).value;
      const snapshot = response.evaluationSnapshot;
      const context = canonical(request.target);
      expect(context).to.deep.equal(v.evaluationContext);
      expect(Object.keys(context)).to.have.members(request.target.brandId
        ? ['organizationId', 'brandId'] : ['organizationId']);
      expect(snapshot.name).to.equal(request.name);
      expect(snapshot.definition.name).to.equal(request.name);
      expect(snapshot.definition.flagId).to.equal(request.flagId);
      const scope = context.brandId ? 'brand' : 'organization';
      expect(snapshot.definition.selfService?.scope === scope).to.equal(v.savedChoiceApplicable);
      if (v.savedChoiceApplicable) {
        expect(snapshot.slots.selfService).to.deep.equal(response.slot);
      } else {
        expect(request.command).to.deep.equal({ reset: true });
        expect(request.policyBasis.source).to.equal('management_reset');
        expect(snapshot.slots.selfService).not.to.deep.equal(response.slot);
      }
      if (response.status === 'noop') {
        expect(response.slot).to.deep.equal(v.beforeChoice);
        expect(v.auditEntries).to.equal(0);
      } else {
        expect(BigInt(response.slot.version)).to.equal(BigInt(v.beforeChoice.version) + 1n);
        expect(response.slot.etag).not.to.equal(v.beforeChoice.etag);
        expect(Date.parse(response.slot.changedAt))
          .to.be.greaterThan(Date.parse(v.beforeChoice.changedAt));
        expect(v.auditEntries).to.equal(1);
      }
      const managed = {};
      ['Organization', 'Brand'].forEach((suffix) => {
        const saved = snapshot.slots[`managed${suffix}`];
        if (saved?.state === 'set') {
          managed[suffix.toLowerCase()] = saved.value;
        }
      });
      const choices = snapshot.slots.selfService?.state === 'set'
        ? { [snapshot.definition.selfService.scope]: snapshot.slots.selfService.value } : {};
      expect(decide({
        definition: snapshot.definition,
        context,
        managed,
        choices,
        groups: Object.fromEntries(snapshot.groups.map((g) => [g.groupId, g])),
      })).to.deep.equal(v.expectedEffective);
      expect(v.expectedRevision.definition).to.equal(snapshot.definition.evaluationVersion);
      ['managedOrganization', 'managedBrand', 'selfService'].forEach((key) => {
        if (Object.hasOwn(v.expectedRevision, key)) {
          expect(v.expectedRevision[key]).to.equal(snapshot.slots[key].version);
        }
      });
      (v.expectedRevision.groups ?? []).forEach((g) => {
        expect(snapshot.groups.find((observed) => observed.groupId === g.groupId).membershipVersion)
          .to.equal(g.membershipVersion);
      });
      expect(v.normalPathStorageCalls).to.deep.equal(['wrpc_fflags_write_choice']);
      expect(v.usageObservation).to.equal(false);
      expect(v.coherenceEvidence).to.equal('requires_downstream_postgresql_test');
    });
  });

  it('separates precommit rollback obligations from acknowledged commit and unknown delivery', () => {
    const validate = ajv.getSchema(`${schemas.$id}#/$defs/ChoiceWriteResponse`);
    const success = cases.cases.find((c) => c.id === 'http-choice-boolean-effective').value;
    vectors.choiceWriteFailureBoundaries.forEach((v) => {
      expect(v.automaticHttpMutationRetry).to.equal(false);
      if (v.phase === 'before_commit') {
        expect(v.committed).to.equal(false);
        expect(v.advanceSlotVersion).to.equal(false);
        expect(v.appendAudit).to.equal(false);
        expect(v.rpcOutcome).to.equal('MutationError');
        expect(ajv.getSchema(`${rpc.$id}#/$defs/wrpc_fflags_write_choiceResponse`)({
          status: 'error', code: v.fault,
        })).to.equal(true);
      } else {
        expect(v.committed).to.equal(true);
        if (v.httpFixture) {
          const failure = cases.cases.find((c) => c.id === v.httpFixture).value;
          expect(validate(failure)).to.equal(true);
          expect(v.httpStatus).to.equal(200);
          expect(failure.choice).to.deep.equal(success.choice);
          expect(failure.changed).to.equal(success.changed);
          expect(failure.effective).to.deep.equal({ status: 'error', code: 'EVALUATION_FAILED' });
        } else {
          expect(v.clientOutcome).to.equal('unknown');
        }
      }
    });
    expect(vectors.choiceWriteSqlObligations.state).to.equal('requires_downstream_postgresql_tests');
    expect(vectors.choiceWriteSqlObligations.runtimeEvidence).to.equal(null);
    expect(vectors.choiceWriteSqlObligations.cases).to.have.length(8);
    expect(inputs.choiceWriteSnapshot.runtimeEvidence).to.equal(null);
    expect(inputs.choiceWriteSnapshot.enabled).to.equal(false);
    expect(inputs.choiceWriteSnapshot.usageObservation).to.equal(false);
    expect(inputs.choiceWriteSnapshot.normalPathStorageCalls).to.deep.equal(['wrpc_fflags_write_choice']);
  });

  it('makes escaped definition and aggregate response byte budgets explicit precommit gates', () => {
    const example = cases.cases.find((c) => c.id === 'rpc_fflags_snapshot-response').value;
    const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
    const make = (length) => {
      const flag = structuredClone(example.flags[0]);
      flag.groups = [];
      flag.definition.rules[0].conditions = [{
        attribute: 'userKey',
        op: 'in',
        values: Array.from({ length: 64 }, (_, i) => `${i}:${'\u0001'.repeat(length)}`),
      }];
      return flag;
    };
    const below = make(155);
    const above = make(180);
    const validate = ajv.getSchema(`${rpc.$id}#/$defs/SnapshotFlag`);
    expect(validate(below)).to.equal(true);
    expect(validate(above)).to.equal(true);
    expect(bytes(below.definition)).to.be.lessThan(inputs.budgets.definitionBytes);
    expect(bytes(above.definition)).to.be.greaterThan(inputs.budgets.definitionBytes);
    const batch = {
      contractVersion: '1',
      flags: Array.from({ length: 20 }, (_, i) => {
        const flag = structuredClone(below);
        flag.name = `llmo.bytes-${i}`;
        flag.definition.name = flag.name;
        flag.definition.flagId = `00000003-0003-4003-8003-${String(i + 10).padStart(12, '0')}`;
        return flag;
      }),
    };
    expect(ajv.getSchema(`${rpc.$id}#/$defs/rpc_fflags_snapshotResponse`)(batch)).to.equal(true);
    expect(bytes(batch)).to.be.greaterThan(inputs.budgets.responseBytes);
    const gate = inputs.items.find((item) => item.id === 'operational-budgets');
    expect(gate.gate).to.match(/escaped UTF-8.*before commit/);
    const sql = inputs.items.find((item) => item.id === 'rpc-deployment');
    expect(sql.gate).to.match(/post-DML own-write visibility/);
    expect(sql.evidenceRequired).to.match(/not SQL evidence/);
  });

  it('covers the approved route family without touching or aliasing legacy URLs', () => {
    // Frozen base has34 operations; approved immutable-ID history adds exactly one.
    expect(operations).to.have.length(35);
    expect(new Set(operations.map(({ operation }) => operation.operationId)).size).to.equal(35);
    operations.forEach(({ path, operation }) => {
      expect(path).to.match(/^\/feature-flags(?:\/|$)/);
      assertAuthenticated(operation);
      expect(operation.responses).not.to.have.property('304');
      Object.values(operation.responses).filter((r) => r.content).forEach((response) => {
        const { schema: responseSchema } = response.content['application/json'];
        expect(ajv.compile(resolveHttpSchema(responseSchema))).to.be.a('function');
      });
    });
    expect(spec.paths['/feature-flags/evaluate'].post['x-authority']).to.equal('evaluation');
    expect(spec.paths['/feature-flags/preview'].post['x-authority']).to.equal('management');
    expect(spec.paths['/feature-flags/flag/{name}/scopes'].get['x-authority']).to.equal('management');
    const target = spec.paths['/feature-flags/flag/{name}/assignments/organizations/{organizationId}'];
    expect(target.get.responses['200'].content['application/json'].schema.$ref).to.match(/CustomerSlot$/);
    expect(target.patch['x-authority']).to.equal('customer-write');
    expect(target.put['x-authority']).to.equal('management');
    expect(target.delete['x-authority']).to.equal('management');
  });

  it('pins name-addressed routes and the approved ID history extension without aliases', () => {
    const actual = operations.map(({ path, method, operation }) => ({
      path, method, operationId: operation.operationId,
    }));
    expect(actual).to.have.deep.members(currentHttpRoutes);
    expect(vectors.httpRoutes).to.have.length(34);
    expect(vectors.absentHttpPaths).to.have.length(6);
    vectors.absentHttpPaths.forEach((path) => expect(spec.paths).not.to.have.property(path));
    const perFlag = operations.filter(({ path }) => path.includes('{name}'));
    expect(perFlag).to.have.length(14);
    perFlag.forEach(({ path }) => expect(path).to.match(/^\/feature-flags\/flag\/\{name\}(?:\/|$)/));
    const validate = ajv.getSchema(`${schemas.$id}#/$defs/Name`);
    vectors.httpNamePaths.forEach(({ name, path }) => {
      expect(validate(name)).to.equal(true);
      expect(path).to.equal(`/feature-flags/flag/${encodeURIComponent(name)}`);
      expect(['evaluate', 'preview', 'prefixes', 'groups', 'assignments']
        .map((word) => `/feature-flags/${word}`)).not.to.include(path);
    });
  });

  it('rejects missing, empty, anonymous and unknown OpenAPI security requirements', () => {
    const unsigned = structuredClone(spec);
    delete unsigned.security;
    expect(() => assertAuthenticated({}, unsigned)).to.throw();
    [[], [{}], [{ UnknownScheme: [] }]].forEach((security) => {
      expect(() => assertAuthenticated({ security })).to.throw();
    });
    expect(() => assertAuthenticated({})).not.to.throw();
    expect(() => assertAuthenticated({ security: [{ AdobeSession: [] }] })).not.to.throw();
  });

  it('resolves real public schema refs without accepting wrong files or losing nested refs', () => {
    const prefix = '../feature-flag-service/contracts/v1/schemas.json#/$defs/';
    const input = {
      type: 'object',
      properties: {
        value: { $ref: `${prefix}Scalar` },
        label: { oneOf: [{ $ref: `${prefix}BooleanValue` }, { $ref: `${prefix}StringValue` }] },
      },
      required: ['value', 'label'],
      additionalProperties: false,
    };
    const before = structuredClone(input);
    const resolved = resolveHttpSchema(input);
    expect(resolved.properties.value.$ref).to.equal(`${schemas.$id}#/$defs/Scalar`);
    const validate = ajv.compile(resolved);
    expect(validate({ value: false, label: '' })).to.equal(true);
    expect(validate({ value: 1.5, label: true })).to.equal(true);
    expect(validate({ value: null, label: '' })).to.equal(false);
    expect(validate({ value: false, label: 1 })).to.equal(false);
    expect(input).to.deep.equal(before);
    expect(() => resolveHttpSchema({ $ref: '../wrong-file.json#/$defs/Scalar' })).to.throw();
    expect(() => ajv.compile(resolveHttpSchema({ $ref: `${prefix}MissingDefinition` })))
      .to.throw();
  });

  it('pins condition-header declarations and exactly-one semantics for every conditional operation', () => {
    expect(vectors.conditionOperations).not.to.be.empty;
    expect(vectors.conditionHeaders).not.to.be.empty;
    const modes = new Map(vectors.conditionOperations.map((v) => [v.operationId, v.condition]));
    operations.forEach(({ operation }) => {
      const mode = modes.get(operation.operationId);
      const headers = (operation.parameters ?? []).filter((p) => p.in === 'header'
        && ['If-Match', 'If-None-Match'].includes(p.name));
      expect(operation['x-condition']).to.equal(mode);
      if (!mode) {
        expect(headers).to.be.empty;
        return;
      }
      const names = {
        'match-only': ['If-Match'],
        'create-only': ['If-None-Match'],
        'exactly-one': ['If-Match', 'If-None-Match'],
      }[mode];
      expect(headers.map((p) => p.name)).to.have.members(names);
      headers.forEach((p) => expect(p.required).to.equal(mode !== 'exactly-one'));
      const shape = {
        type: 'object',
        properties: Object.fromEntries(headers.map((p) => [p.name, p.schema])),
        required: headers.filter((p) => p.required).map((p) => p.name),
        additionalProperties: false,
      };
      if (mode === 'exactly-one') {
        shape.oneOf = [{ required: ['If-Match'] }, { required: ['If-None-Match'] }];
      }
      const validate = ajv.compile(resolveHttpSchema(shape));
      vectors.conditionHeaders.forEach((v) => {
        expect(validate(v.headers), `${operation.operationId}: ${JSON.stringify(v.headers)}`)
          .to.equal(v.validModes.includes(mode));
      });
    });
    expect(operations.filter(({ operation }) => operation['x-condition'])).to.have.length(modes.size);
  });

  it('requires receipted definition resume and all initial/resumed import receipt headers', () => {
    expect(vectors.importHttpResponses).not.to.be.empty;
    const resume = spec.paths['/feature-flags'].post.responses['200'];
    expect(resume.content['application/json'].schema.$ref).to.match(/MigrationDefinitionResponse$/);
    expect(resume.headers['X-FF-Receipt'].required).to.equal(true);
    vectors.importHttpResponses.forEach((v) => {
      const { operation } = operations
        .find(({ operation: op }) => op.operationId === v.operationId);
      const response = operation.responses[v.status];
      const receiptHeader = response.headers['X-FF-Receipt'];
      expect(receiptHeader.schema.$ref).to.match(/\/Id$/);
      expect(receiptHeader.description).to.match(/Required.*migration/);
      const body = cases.cases.find((fixture) => fixture.id === v.bodyFixture).value;
      const validBody = ajv.compile(resolveHttpSchema(response.content['application/json'].schema))(body);
      const headerValue = v.headers['X-FF-Receipt'];
      const validHeaders = body.receipt
        ? headerValue === body.receipt.receiptId
        : !receiptHeader.required && headerValue === undefined;
      expect(validBody && validHeaders, `${v.operationId}/${v.status}/${v.bodyFixture}`)
        .to.equal(v.valid);
    });
  });

  it('validates JSON scalar filters exactly once and distinguishes string/Boolean values', () => {
    const ids = ['listFlagFleetAssignmentsV1', 'listFlagAssignmentsV1'];
    ids.forEach((id) => {
      const { operation } = operations.find(({ operation: op }) => op.operationId === id);
      const parameter = operation.parameters.find((p) => p.name === 'value');
      expect(parameter).not.to.have.property('schema');
      expect(parameter.content['application/json'].schema.$ref).to.match(/\/Scalar$/);
      const validate = ajv.compile(resolveHttpSchema(parameter.content['application/json'].schema));
      vectors.filterTransport.forEach((v) => {
        const decoded = JSON.parse(v.serialized);
        expect(validate(decoded), `${id}/${v.id}`).to.equal(v.valid);
        if (v.valid) {
          expect(decoded).to.deep.equal(v.decoded);
        }
      });
    });
    expect(JSON.parse('"false"')).not.to.equal(JSON.parse('false'));
    expect(httpErrors.statuses['414']).to.deep.equal(['URI_TOO_LONG']);
    expect(schemas.$defs.HttpError.properties.error.properties.code.enum).to.include('URI_TOO_LONG');
    operations.forEach(({ operation }) => {
      expect(operation.responses['414'].$ref).to.equal('#/components/responses/Error414');
    });
  });

  it('bounds aggregate encoded request targets without promising giant filter URLs', () => {
    const maximum = schemas.$defs.StringValue.maxLength;
    const budget = inputs.budgets.requestTargetBytes;
    const target = (serialized) => `/feature-flags/assignments?value=${encodeURIComponent(serialized)}`;
    const bytes = (serialized) => Buffer.byteLength(target(serialized), 'utf8');
    const validate = ajv.getSchema(`${schemas.$id}#/$defs/Scalar`);
    const serialized = [
      JSON.stringify('"'.repeat(maximum)),
      JSON.stringify('\u0001'.repeat(maximum)),
      JSON.stringify('😀'.repeat(maximum)),
      `"${'\\ud83d\\ude00'.repeat(maximum)}"`,
    ];
    serialized.forEach((value) => {
      expect(validate(JSON.parse(value))).to.equal(true);
      expect(bytes(value)).to.be.greaterThan(budget);
    });
    // Construct otherwise-valid 4096-codepoint strings whose aggregate encoded
    // target is exactly below/at/above the baseline, not just a decoded length.
    [budget - 1, budget, budget + 1].forEach((size) => {
      const delta = size - bytes(JSON.stringify('x'.repeat(maximum)));
      const unicode = delta % 2;
      const spaces = (delta - 5 * unicode) / 2;
      const value = 'é'.repeat(unicode) + ' '.repeat(spaces)
        + 'x'.repeat(maximum - unicode - spaces);
      expect(validate(value)).to.equal(true);
      expect(bytes(JSON.stringify(value))).to.equal(size);
      expect(bytes(JSON.stringify(value)) <= budget).to.equal(size <= budget);
    });
    expect(budget).to.equal(8192);
    expect(inputs.budgets.requestTargetBudgetStatus).to.equal('pending_measurement');
    const gate = inputs.items.find((item) => item.id === 'operational-budgets');
    expect(gate.gate).to.match(/gateway\/Fastly/);
    Object.values(inputs.environmentInputs).forEach((environment) => {
      expect(environment.requestTargetBudgetApproval).to.equal(null);
      expect(environment.requestTargetMeasurementEvidence).to.equal(null);
      expect(environment.enabled).to.equal(false);
    });
  });

  vectors.precedence.forEach((v) => {
    it(`pins precedence fixture: ${v.id}`, () => {
      expect(decide(v.input)).to.deep.equal(v.expected);
    });
  });
  vectors.conditional.forEach((v) => {
    it(`pins conditional fixture: ${v.id}`, () => {
      expect(conditional(v.input)).to.equal(v.expected);
    });
  });
  vectors.writes.forEach((v) => {
    it(`pins generation/parent/policy/slot fixture: ${v.id}`, () => {
      expect(writeOutcome(v.input)).to.equal(v.expected);
    });
  });
  vectors.authorization.forEach((v) => {
    it(`pins authorization boundary: ${v.id}`, () => {
      expect(authorize(v.input)).to.equal(v.expected);
    });
  });

  it('pins longest ACTIVE prefix binding with a nonempty suffix and live inheritance', () => {
    vectors.prefixes.forEach((v) => {
      const match = v.registrations.filter((p) => p.active && v.name.startsWith(p.prefix)
        && v.name.length > p.prefix.length).sort((a, b) => b.prefix.length - a.prefix.length)[0];
      expect(v.existingPrefixId ?? match?.prefixId ?? null).to.equal(v.expectedPrefixId);
      const bound = v.registrations.find((p) => p.prefixId === v.expectedPrefixId);
      expect(v.override ?? bound?.capability ?? null).to.equal(v.expectedCapability);
    });
  });

  it('requires canonical unique group observations and complete negative baselines', () => {
    const { groups } = wire.ok.evaluationRevision;
    expect(groups).to.deep.equal([...groups].sort((a, b) => a.groupId.localeCompare(b.groupId)));
    expect(new Set(groups.map((g) => g.groupId)).size).to.equal(groups.length);
    expect(groups[0].membershipVersion).to.equal('0');
    expect(same(wire.ok.evaluationRevision, wire.groupChanged.evaluationRevision)).to.equal(false);
    expect(same(wire.ok.flagId, wire.replacement.flagId)).to.equal(false);
    const mixedIds = Object.values(wire.mixedResponse.results)
      .filter((r) => r.flagId).map((r) => r.flagId);
    expect(new Set(mixedIds).size).to.equal(mixedIds.length);
  });

  it('normalizes allocated UUIDs without changing case-sensitive flag names or targeting strings', () => {
    const lower = { organizationId: '01946de0-1234-7000-abcd-0123456789ab' };
    expect(same(lower, { organizationId: lower.organizationId.toUpperCase() })).to.equal(true);
    expect(same(lower, { ...lower, applicationEnvironment: 'demo' })).to.equal(false);
    expect(same({ name: 'llmo.Chart' }, { name: 'llmo.chart' })).to.equal(false);
    expect(same({ userKey: 'USER' }, { userKey: 'user' })).to.equal(false);
  });

  it('rejects duplicate names before evaluation, including identical declared types', () => {
    vectors.duplicateSelections.forEach((v) => {
      const names = v.flags.map((f) => f.name);
      expect(new Set(names).size !== names.length).to.equal(true);
      expect(v.expected).to.equal('DUPLICATE_FLAG_NAME');
    });
  });

  it('pins correction boundary, immutable recreation and resource-lifecycle acceptance obligations', () => {
    vectors.correctionWindow.forEach((v) => {
      expect(v.ageMilliseconds < 24 * 60 * 60 * 1000).to.equal(v.releaseName);
    });
    expect(wire.replacement.flagId).not.to.equal(wire.ok.flagId);
    expect(vectors.lifecycle).to.have.length(10);
    vectors.lifecycle.forEach((v) => {
      expect(v.preserveDefinitionsGroupsBusinessData).to.equal(true);
      expect(v.historyKeepsSourceOwnerPair).to.equal(true);
      expect(v.appendAudit).to.equal(v.advanceExactTombstones);
      if (v.advanceExactTombstones) {
        expect(v.cleanupFailureRollsBackRootOperation).to.equal(true);
      }
    });
    expect(vectors.legacyCompatibility[2].effect).to.equal('store_false_not_reset');
    expect(vectors.legacyCompatibility[0].newEvaluatorReadsLegacy).to.equal(false);
  });

  it('keeps every section-13 input owned with an explicit baseline and release disposition', () => {
    expect(inputs.items).to.have.length(13);
    inputs.items.forEach((item) => {
      expect(item.routeThrough).to.equal('Aurelio');
      ['id', 'owner', 'baseline', 'gate', 'evidenceRequired', 'status'].forEach((key) => {
        expect(item[key], `${item.id}/${key}`).to.be.a('string').and.not.to.equal('');
      });
      if (item.externalApproval) {
        expect(item.status).to.equal('pending');
        expect(item.enabled).to.equal(false);
      }
    });
    expect(inputs.publication.repository).to.equal('Adobe-AEM-Sites/spacecat-shared');
    expect(inputs.dashboard.repository).to.equal('Adobe-AEM-Sites/mystique');
    expect(inputs.dashboard.newHost).to.equal(false);
  });
});
