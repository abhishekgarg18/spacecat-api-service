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
// @ts-check
import { z } from 'zod';
import { StorageError } from './errors.js';
// v1 at 6f9d01c8. Keep these small explicit DTOs in JS: no runtime filesystem,
// schema fetching, coercion, unknown-key stripping or dev-only Ajv dependency.
/** @param {number} max @param {number} [min] */
export const text = (max, min = 1) => z.string().refine((s) => !s.includes('\0')
    && [...s].length >= min && [...s].length <= max);
export const idSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
export const versionSchema = z.string().regex(/^(0|[1-9][0-9]{0,18})$/)
  .refine((s) => s.length < 19 || s <= '9223372036854775807');
export const typeSchema = z.enum(['boolean', 'int', 'uint', 'double', 'string']);
export const nameSchema = text(255).refine((s) => /^[A-Za-z0-9._-]+$/.test(s) && !/^\.+$/.test(s));
const prefix = text(128).refine((s) => /^[A-Za-z0-9._-]+$/.test(s) && !/^\.+$/.test(s));
const etag = text(512).refine((s) => /^"ff1\.[A-Za-z0-9_-]+"$/.test(s));
/** Pinned Ajv/addFormats date-time acceptance, including management-only cutoffs.
 * No Date conversion: retain the original input spelling and sub-microsecond text.
 * @param {string} s
 */
function validTime(s) {
  const parts = s.split(/t|\s/i);
  if (parts.length !== 2) {
    return false;
  }
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(parts[0]);
  const t = /^(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)(z|([+-])(\d{2})(?::?(\d{2}))?)$/i.exec(parts[1]);
  if (!d || !t) {
    return false;
  }
  const [year, month, day] = d.slice(1).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month]) {
    return false;
  }
  const hour = Number(t[1]);
  const minute = Number(t[2]);
  const second = Number(t[3]);
  const sign = t[5] === '-' ? -1 : 1;
  const offsetHour = Number(t[6] || 0);
  const offsetMinute = Number(t[7] || 0);
  if (offsetHour > 23 || offsetMinute > 59) {
    return false;
  }
  if (hour <= 23 && minute <= 59 && second < 60) {
    return true;
  }
  const utcMinute = minute - offsetMinute * sign;
  const utcHour = hour - offsetHour * sign - (utcMinute < 0 ? 1 : 0);
  return (utcHour === 23 || utcHour === -1) && (utcMinute === 59
     || utcMinute === -1) && second < 61;
}
const time = z.string().refine(validTime);
// Reuse the released input Time profile without narrowing or Date conversion.
export const inputTimeSchema = time;
export const producedTimeSchema = time.refine((s) => /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(s));
export const scalarSchema = z.union([z.boolean(), z.number().finite(), text(4096, 0)]);
/** @typedef {z.infer<typeof typeSchema>} FlagType */
/** @typedef {z.infer<typeof scalarSchema>} Scalar */
/** @param {FlagType} type @param {unknown} value */
export function scalarMatches(type, value) {
  if (type === 'boolean') {
    return typeof value === 'boolean';
  }
  if (type === 'string') {
    return text(4096, 0).safeParse(value).success;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return false;
  }
  return type === 'double' || (Number.isSafeInteger(value) && (type !== 'uint' || value >= 0));
}
const scope = z.enum(['organization', 'brand']);
const uuidFields = new Set(['organizationId', 'brandId', 'siteId']);
export const contextSchema = z.object({
  organizationId: idSchema.optional(),
  brandId: idSchema.optional(),
  siteId: idSchema.optional(),
  resourceImsOrgId: text(255).optional(),
  viewerImsOrgId: text(255).optional(),
  siteBaseUrl: text(2048).optional(),
  userKey: text(255).optional(),
  entitlementId: text(255).optional(),
  productCode: text(255).optional(),
  tier: text(255).optional(),
  applicationEnvironment: text(255).optional(),
}).strict().refine((v) => !(v.brandId || v.siteId) || !!v.organizationId);
/** @typedef {z.infer<typeof contextSchema>} FlagContext */
export const selectionSchema = z.object({ name: nameSchema, expectedType: typeSchema }).strict();
/** @typedef {z.infer<typeof selectionSchema>} Selection */
const target = z.object({ organizationId: idSchema, brandId: idSchema.optional() }).strict();
// The same target instance used inside refined managed-write request envelopes.
export const targetSchema = target;
const attribute = z.enum(['organizationId', 'resourceImsOrgId', 'viewerImsOrgId',
  'brandId', 'siteId',
  'siteBaseUrl', 'userKey', 'entitlementId', 'productCode', 'tier', 'applicationEnvironment']);
const literalCondition = z.union([
  z.object({ op: z.literal('eq'), attribute, value: text(2048) }).strict(),
  z.object({
    op: z.literal('in'),
    attribute,
    values: z.array(text(2048)).min(1).max(128)
      .refine((v) => new Set(v).size === v.length),
  }).strict(),
]).refine((v) => !uuidFields.has(v.attribute)
    || (v.op === 'eq' ? [v.value] : v.values).every((s) => idSchema.safeParse(s).success));
export const conditionSchema = z.union([
  literalCondition, z.object({ op: z.literal('inGroup'), groupId: idSchema }).strict(),
]);
export const ruleSchema = z.object({
  id: text(128).refine((s) => /^[A-Za-z0-9._-]+$/.test(s)),
  conditions: z.array(conditionSchema).min(1).max(16),
  value: scalarSchema,
}).strict();
/** @typedef {z.infer<typeof ruleSchema>} Rule */
const capability = z.enum(['llmo/can_view', 'llmo/can_configure', 'llmo/can_onboard',
  'llmo/can_deploy', 'llmo/can_manage_users', 'aso/can_view', 'aso/can_edit',
  'aso/can_configure', 'aso/can_deploy', 'aso/can_manage_users']);
const selfService = z.object({ scope, requiredCapability: capability.optional() }).strict();
const createFields = {
  name: nameSchema,
  type: typeSchema,
  disabled: z.boolean(),
  disabledValue: scalarSchema,
  defaultValue: scalarSchema,
  rules: z.array(ruleSchema).max(64),
  selfService: selfService.optional(),
  description: text(4096, 0).optional(),
  owner: text(255).optional(),
};
/** @param {{type: FlagType, defaultValue: Scalar, disabledValue: Scalar,
 * rules: Rule[], selfService?: unknown}} d */
const typedDefinition = (d) => scalarMatches(d.type, d.defaultValue)
    && scalarMatches(d.type, d.disabledValue) && d.rules.every((r) => scalarMatches(
  d.type,
  r.value,
))
    && (d.type === 'boolean' || d.selfService === undefined);
const createDefinition = z.object(createFields).strict().refine(typedDefinition);
const selfServicePatch = z.object({
  scope: scope.optional(),
  requiredCapability: capability.nullable().optional(),
})
  .strict().refine((v) => Object.keys(v).length > 0);
const definitionPatch = z.object({
  disabled: z.boolean().optional(),
  disabledValue: scalarSchema.optional(),
  defaultValue: scalarSchema.optional(),
  rules: z.array(ruleSchema).max(64).optional(),
  selfService: selfServicePatch.nullable().optional(),
  description: text(4096, 0).optional(),
  owner: text(255).optional(),
}).strict().refine((v) => Object.keys(v).length > 0);
const sourceTimes = z.object({
  disabled: time,
  disabledValue: time,
  defaultValue: time,
  selfService: time,
  rules: z.record(text(128).refine((s) => /^[A-Za-z0-9._-]+$/.test(s)), time),
}).strict();
export const evaluationDefinitionSchema = z.object({
  name: nameSchema,
  type: typeSchema,
  disabled: z.boolean(),
  disabledValue: scalarSchema,
  defaultValue: scalarSchema,
  rules: z.array(ruleSchema).max(64),
  flagId: idSchema,
  evaluationVersion: versionSchema,
  sourceChangedAt: sourceTimes,
  selfService: z.object({ scope }).strict().optional(),
}).strict().refine(typedDefinition);
const definition = z.object({
  ...createFields,
  flagId: idSchema,
  prefixId: idSchema,
  createdAt: time,
  lastUpdatedAt: time,
  evaluationChangedAt: time,
  editVersion: versionSchema,
  evaluationVersion: versionSchema,
  writePolicyVersion: versionSchema,
  etag,
  sourceChangedAt: sourceTimes,
  lastRequestedAt: time.nullable(),
}).strict().refine(typedDefinition);
const setSlot = z.object({
  state: z.literal('set'),
  type: typeSchema,
  value: scalarSchema,
  version: versionSchema,
  etag,
  changedAt: time,
}).strict().refine((s) => scalarMatches(s.type, s.value));
const unsetSlot = z.object({
  state: z.literal('unset'), version: versionSchema, etag, changedAt: time.nullable(),
}).strict();
export const slotSchema = z.union([setSlot, unsetSlot]);
/** @typedef {z.infer<typeof slotSchema>} Slot */
const customerSlot = slotSchema.refine((s) => s.state === 'unset' || s.type === 'boolean');
const groupObservation = z.object({
  groupId: idSchema,
  kind: scope,
  present: z.boolean(),
  membershipVersion: versionSchema,
  changedAt: time.nullable(),
}).strict();
/** @typedef {z.infer<typeof groupObservation>} GroupObservation */
const resultError = z.object({
  status: z.literal('error'),
  code: z.enum(['FLAG_NOT_FOUND', 'TYPE_MISMATCH', 'INVALID_CONFIGURATION', 'GROUP_UNAVAILABLE']),
  expectedType: typeSchema.optional(),
  actualType: typeSchema.optional(),
}).strict().refine((e) => e.code !== 'TYPE_MISMATCH' || !!(e.expectedType && e.actualType));
export const snapshotDataSchema = z.object({
  name: nameSchema,
  definition: evaluationDefinitionSchema,
  slots: z.object({
    managedOrganization: slotSchema.optional(),
    managedBrand: slotSchema.optional(),
    selfService: customerSlot.optional(),
  }).strict(),
  groups: z.array(groupObservation),
}).strict().refine((s) => Object.values(s.slots).every((v) => v.state === 'unset'
   || v.type === s.definition.type)
    && (s.definition.type === 'boolean' || s.slots.selfService === undefined));
export const snapshotFlagSchema = z.union([snapshotDataSchema,
  z.object({ name: nameSchema, error: resultError }).strict()]);
/** @typedef {z.infer<typeof snapshotDataSchema>} SnapshotData */
/** @typedef {z.infer<typeof snapshotFlagSchema>} SnapshotFlag */
export const snapshotResponseSchema = z.object({
  contractVersion: z.literal('1'),
  flags: z.array(snapshotFlagSchema).min(1),
}).strict();
/** @typedef {z.infer<typeof snapshotResponseSchema>} SnapshotResponse */
const scopePair = z.object({ managed: slotSchema, selfService: customerSlot }).strict();
const scopeInspection = z.object({
  flagId: idSchema,
  target,
  organization: scopePair,
  brand: scopePair.optional(),
  activeSelfServiceScope: scope.nullable(),
}).strict();
const defaults = z.union([
  z.object({
    capabilityNamespace: z.literal('llmo'),
    defaultCapability: z.enum(['can_view',
      'can_configure', 'can_onboard', 'can_deploy', 'can_manage_users']),
  }).strict(),

  z.object({
    capabilityNamespace: z.literal('aso'),
    defaultCapability: z.enum(['can_view',
      'can_edit', 'can_configure', 'can_deploy', 'can_manage_users']),
  }).strict(),

]);
const registration = z.object({
  prefixId: idSchema,
  prefix,
  active: z.boolean(),
  selfServiceDefaults: defaults.nullable(),
  editVersion: versionSchema,
  policyVersion: versionSchema,
  etag,
}).strict();
const nextCursor = text(2048).nullable();
const prefixList = z.object({
  activeListEtag: etag,
  items: z.array(registration).max(200),
  nextCursor,
}).strict();
const groupFields = { name: text(255), kind: scope, description: text(4096, 0).optional() };
const createGroup = z.object(groupFields).strict();
const groupPatch = z.object({ name: text(255).optional(), description: text(4096, 0).optional() })
  .strict().refine((v) => Object.keys(v).length > 0);
const group = z.object({
  ...groupFields,
  groupId: idSchema,
  editVersion: versionSchema,
  etag,
  createdAt: time,
  lastUpdatedAt: time,
}).strict();
const member = z.object({
  groupId: idSchema,
  target,
  present: z.boolean(),
  membershipVersion: versionSchema,
  etag,
  changedAt: time.nullable(),
}).strict();
const actor = z.object({
  kind: z.enum(['human', 'technical_account',
    'resource_lifecycle']),
  subjectId: text(255),
}).strict();
const policyBasis = z.union([
  z.object({
    source: z.literal('override'),
    requiredCapability: capability,
    flagWritePolicyVersion: versionSchema,
  }).strict(),
  z.object({
    source: z.literal('prefix'),
    requiredCapability: capability,
    flagWritePolicyVersion: versionSchema,
    prefixId: idSchema,
    prefixPolicyVersion: versionSchema,
  }).strict(),
  z.object({ source: z.literal('management_reset'), flagWritePolicyVersion: versionSchema }).strict(),

]);
const uniquePrefixes = z.array(prefix).refine((v) => new Set(v).size === v.length);
const auditChange = z.union([
  z.object({ kind: z.literal('slot'), before: slotSchema, after: slotSchema }).strict(),
  z.object({ kind: z.literal('member'), before: z.boolean(), after: z.boolean() }).strict(),
  z.object({
    kind: z.literal('definition'),
    before: definitionPatch.nullable(),
    after: z.union([definitionPatch, createDefinition, z.null()]),
  }).strict(),

  z.object({
    kind: z.literal('group'),
    before: groupPatch.nullable(),
    after: z.union([groupPatch, createGroup, z.null()]),
  }).strict(),

  z.object({
    kind: z.literal('prefix_policy'),
    before: defaults.nullable(),
    after: defaults.nullable(),
  }).strict(),
  z.object({
    kind: z.literal('prefix_active'),
    activated: uniquePrefixes,
    retired: uniquePrefixes,
  }).strict(),
]);
const auditEvent = z.object({
  eventId: idSchema,
  at: time,
  actor,
  reason: text(1024),
  operation: z.enum(['create', 'edit', 'delete', 'set', 'reset', 'add_member',
    'remove_member', 'resource_move', 'resource_delete', 'prefix_policy',
    'prefix_active']),
  flagId: idSchema.optional(),
  groupId: idSchema.optional(),
  prefixId: idSchema.optional(),
  target: target.optional(),
  slotKind: z.enum(['managed', 'customer']).optional(),
  beforeVersion: versionSchema,
  afterVersion: versionSchema,
  policyBasis: policyBasis.optional(),
  receiptId: idSchema.optional(),
  change: auditChange,
}).strict().refine((e) => {
  if (!e.flagId && !e.groupId && !e.prefixId) {
    return false;
  }
  if (e.change.kind === 'slot') {
    if (!e.flagId || !e.target || !e.slotKind) {
      return false;
    }
    if (e.slotKind === 'customer' && (!customerSlot.safeParse(e.change.before).success
            || !customerSlot.safeParse(e.change.after).success
            || (e.actor.kind !== 'resource_lifecycle' && !e.policyBasis))) {
      return false;
    }
  }
  if (e.change.kind === 'member' && (!e.groupId || !e.target)) {
    return false;
  }
  if (e.change.kind === 'definition' && !e.flagId) {
    return false;
  }
  if (e.change.kind === 'group' && !e.groupId) {
    return false;
  }
  if (['prefix_policy', 'prefix_active'].includes(e.change.kind) && !e.prefixId) {
    return false;
  }
  return e.policyBasis?.source !== 'management_reset' || (e.slotKind === 'customer'
     && e.operation === 'reset'
        && e.change.kind === 'slot' && e.change.after.state === 'unset');
});
const assignment = z.object({
  flagId: idSchema,
  name: nameSchema,
  target,
  kind: z.enum(['managed', 'customer']),
  slot: slotSchema,
}).strict()
  .refine((a) => a.kind !== 'customer' || customerSlot.safeParse(a.slot).success);
const pageRequest = z.object({
  limit: z.number().int().min(1).max(200)
    .optional(),
  cursor: text(2048).optional(),
}).strict();
/** @template {z.ZodTypeAny} T @param {T} item */
const page = (item) => z.object({ items: z.array(item).max(200), nextCursor }).strict();
const match = z.object({ kind: z.literal('match'), etag }).strict();
const createOnly = z.object({ kind: z.literal('create_only') }).strict();
const condition = z.union([match, createOnly]);
const parent = z.object({ flagId: idSchema, definitionEditVersion: versionSchema }).strict();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const importFields = { importId: idSchema, manifestDigest: digest, sourceRecordDigest: digest };
const migration = z.object({ ...importFields, parent }).strict();
const receipt = z.object({
  ...importFields,
  receiptId: idSchema,
  flagId: idSchema,
  committedAt: time,
  resultEtag: etag,
  parent: parent.optional(),
}).strict();
const deleted = z.object({ deletedId: idSchema, nameReleased: z.boolean().optional() }).strict();
const mutationError = z.object({
  status: z.literal('error'),
  code: z.enum([
    'INVALID_REQUEST', 'DUPLICATE_FLAG_NAME', 'INVALID_CONTEXT', 'INVALID_CAPABILITY',
    'UNSUPPORTED_SCOPE',
    'UNAUTHENTICATED', 'FORBIDDEN', 'POLICY_UNMAPPED', 'RESOURCE_NOT_FOUND', 'FLAG_NOT_FOUND',
    'GROUP_NOT_FOUND', 'PREFIX_NOT_FOUND', 'NAME_RESERVED', 'GROUP_IN_USE',
    'PARENT_CHANGED', 'POLICY_CHANGED',
    'IMPORT_CONFLICT', 'CONDITION_FAILED', 'GENERATION_CHANGED', 'PAYLOAD_TOO_LARGE',
    'WORK_BUDGET_EXCEEDED',
    'VALUE_TYPE_MISMATCH', 'INVALID_CONFIGURATION', 'PRECONDITION_REQUIRED', 'CONCURRENCY_LIMIT',
    'STORAGE_UNAVAILABLE', 'AUTHORIZATION_UNAVAILABLE', 'DEADLINE_EXCEEDED', 'APPROVAL_REQUIRED',
  ]),
}).strict();
const version = z.literal('1');
const auditFields = {
  contractVersion: version, actor, reason: text(1024), requestId: text(128),
};
const namedFields = { ...auditFields, name: nameSchema, flagId: idSchema };
const writeFields = { ...namedFields, target, condition };
const reset = z.object({ reset: z.literal(true) }).strict();
const choiceCommand = z.union([z.object({ value: z.boolean() }).strict(), reset]);
const managedCommand = z.union([z.object({ value: scalarSchema }).strict(), reset]);
/** @template {z.ZodTypeAny} T @param {T} dto */
const response = (dto) => z.union([dto, mutationError]);
/** @template {z.ZodTypeAny} T @param {T} record @param {['ok', ...('noop')[]]} [statuses] */
const recordResponse = (record, statuses = ['ok', 'noop']) => response(z.object({
  status: z.enum(statuses),
  record,
}).strict());
/** @template {z.ZodTypeAny} T @param {T} body */
const request = (body) => z.object({ p_request: body }).strict();
/** @param {{command: object, condition: {kind: string}}} v */
const resetCondition = (v) => !('reset' in v.command) || v.condition.kind === 'match';
// Closed family registry: adapters expose named methods, never a caller-selected RPC string.
export const families = {
  snapshot: {
    rpc: 'rpc_fflags_snapshot',
    request: request(z.object({
      contractVersion: version,
      context: contextSchema,
      flags: z.array(selectionSchema).min(1),
    }).strict()),
    response: snapshotResponseSchema,
  },
  createDefinition: {
    rpc: 'wrpc_fflags_create_definition',
    request: request(z.object({
      ...auditFields,
      definition: createDefinition,
      condition: createOnly,
      migration: z.object(importFields).strict().optional(),
    }).strict()),
    response: response(z.object({
      status: z.enum(['ok', 'resumed']),
      record: definition,
      receipt: receipt.optional(),
    }).strict().refine((v) => v.status !== 'resumed'
       || !!v.receipt)),
  },
  editDefinition: {
    rpc: 'wrpc_fflags_edit_definition',
    request: request(z.object({
      ...namedFields,
      patch: definitionPatch,
      condition: match,
    }).strict()),
    response: recordResponse(definition),
  },

  deleteDefinition: {
    rpc: 'wrpc_fflags_delete_definition',
    request: request(z.object({
      ...namedFields,
      condition: match,
    }).strict()),
    response: recordResponse(
      deleted,
      ['ok'],
    ),
  },
  writeManaged: {
    rpc: 'wrpc_fflags_write_managed',
    request: request(z.object({
      ...writeFields,
      command: managedCommand,
      migration: migration.optional(),
    }).strict()
      .refine(resetCondition).refine((v) => !v.migration || (v.condition.kind === 'create_only'
         && 'value' in v.command))),
    response: response(z.object({
      status: z.enum(['ok', 'noop', 'resumed']),
      slot: slotSchema,
      receipt: receipt.optional(),
    }).strict().refine((v) => v.status !== 'resumed'
       || !!v.receipt)),
  },
  writeChoice: {
    rpc: 'wrpc_fflags_write_choice',
    request: request(z.object({
      ...writeFields,
      command: choiceCommand,
      policyBasis,
    }).strict().refine(resetCondition)
      .refine((v) => v.policyBasis.source !== 'management_reset' || 'reset' in v.command)),
    response: response(z.object({
      status: z.enum(['ok', 'noop']),
      slot: customerSlot,
      evaluationSnapshot: snapshotDataSchema.refine((v) => v.definition.type === 'boolean'),
    }).strict()),
  },
  createGroup: {
    rpc: 'wrpc_fflags_create_group',
    request: request(z.object({
      ...auditFields,
      group: createGroup,
      condition: createOnly,
    }).strict()),
    response: recordResponse(
      group,
      ['ok'],
    ),
  },
  editGroup: {
    rpc: 'wrpc_fflags_edit_group',
    request: request(z.object({
      ...auditFields, groupId: idSchema, patch: groupPatch, condition: match,
    }).strict()),
    response: recordResponse(group),
  },
  deleteGroup: {
    rpc: 'wrpc_fflags_delete_group',
    request: request(z.object({
      ...auditFields,
      groupId: idSchema,
      condition: match,
    }).strict()),
    response: recordResponse(
      deleted,
      ['ok'],
    ),
  },
  writeMember: {
    rpc: 'wrpc_fflags_write_member',
    request: request(z.object({
      ...auditFields, groupId: idSchema, target, present: z.boolean(), condition,
    }).strict().refine((v) => v.present || v.condition.kind === 'match')),
    response: response(z.object({ status: z.enum(['ok', 'noop']), member }).strict()),
  },
  setActivePrefixes: {
    rpc: 'wrpc_fflags_set_active_prefixes',
    request: request(z.object({
      ...auditFields,
      activePrefixes: uniquePrefixes,
      condition: match,
    }).strict()),
    response: recordResponse(prefixList),
  },

  setPrefixPolicy: {
    rpc: 'wrpc_fflags_set_prefix_policy',
    request: request(z.object({
      ...auditFields,
      prefix,
      patch: z.object({ selfServiceDefaults: defaults.nullable() }).strict(),
      condition: match,
    }).strict()),
    response: recordResponse(registration),
  },
  recordUsage: {
    rpc: 'wrpc_fflags_record_usage',
    request: request(z.object({
      contractVersion: version,
      flagIds: z.array(idSchema).min(1).refine((v) => new Set(v).size === v.length),
    }).strict()),
    response: z.object({ status: z.literal('ok') }).strict(),
  },
  listDefinitions: {
    rpc: 'rpc_fflags_list_definitions',
    request: request(z.object({
      contractVersion: version,
      page: pageRequest,
      filters: z.object({
        prefix: prefix.optional(),
        groupId: idSchema.optional(),
        neverRequested: z.boolean().optional(),
        notRequestedSince: time.optional(),
        owner: text(255).optional(),

      }).strict(),
    }).strict()),
    response: response(page(definition)),
  },
  listAssignments: {
    rpc: 'rpc_fflags_list_assignments',
    request: request(z.object({
      contractVersion: version,
      page: pageRequest,
      filters: z.object({
        flagId: idSchema.optional(),
        namePrefix: prefix.optional(),
        organizationId: idSchema.optional(),
        brandId: idSchema.optional(),
        kind: z.enum(['managed', 'customer']).optional(),
        value: scalarSchema.optional(),
        actor: text(255).optional(),
        changedSince: time.optional(),
      }).strict(),
    }).strict()),
    response: response(page(assignment)),
  },
  listGroups: {
    rpc: 'rpc_fflags_list_groups',
    request: request(z.object({
      contractVersion: version,
      page: pageRequest,
      filters: z.object({ kind: scope.optional() }).strict(),
    }).strict()),
    response: response(page(group)),
  },
  listMembers: {
    rpc: 'rpc_fflags_list_members',
    request: request(z.object({
      contractVersion: version,
      page: pageRequest,
      filters: z.object({ groupId: idSchema }).strict(),
    }).strict()),
    response: response(page(member)),
  },
  listHistory: {
    rpc: 'rpc_fflags_list_history',
    request: request(z.object({
      contractVersion: version,
      page: pageRequest,
      filters: z.object({
        flagId: idSchema.optional(),
        groupId: idSchema.optional(),
        actor: text(255).optional(),
        changedSince: time.optional(),
      }).strict().refine((v) => !!v.flagId !== !!v.groupId),
    }).strict()),
    response: response(page(auditEvent)),
  },
  listPrefixImpact: {
    rpc: 'rpc_fflags_list_prefix_impact',
    request: request(z.object({
      contractVersion: version,
      page: pageRequest,
      filters: z.object({ prefixId: idSchema }).strict(),
    }).strict()),
    response: response(page(definition)),
  },
  inspectScopes: {
    rpc: 'rpc_fflags_inspect_scopes',
    request: request(z.object({
      contractVersion: version, name: nameSchema, expectedType: typeSchema, target,
    }).strict()),
    response: response(scopeInspection),
  },
  readPrefixes: {
    rpc: 'rpc_fflags_read_prefixes',
    request: request(z.object({
      contractVersion: version,
      page: pageRequest.optional(),
    }).strict()),
    response: response(prefixList),
  },

  readChoice: {
    rpc: 'rpc_fflags_read_choice',
    request: request(z.object({
      contractVersion: version,
      name: nameSchema,
      target,
    }).strict()),
    response: response(customerSlot),
  },

  readDefinition: {
    rpc: 'rpc_fflags_read_definition',
    request: request(z.object({
      contractVersion: version,
      name: nameSchema,
    }).strict()),
    response: response(definition),
  },

  readGroup: {
    rpc: 'rpc_fflags_read_group',
    request: request(z.object({
      contractVersion: version,
      groupId: idSchema,
    }).strict()),
    response: response(group),
  },
};
/** @typedef {keyof typeof families} Family */
/** @template {Family} K @typedef {z.infer<(typeof families)[K]['request']>['p_request']} Request */
/** @template {Family} K @typedef {z.infer<(typeof families)[K]['response']>} Response */
/** Validate without exposing validator diagnostics or unsafe input in errors.
 * @template {z.ZodTypeAny} T @param {T} schema @param {unknown} value
 * @param {string} [code] @returns {z.infer<T>}
 */
export function parse(schema, value, code = 'STORAGE_UNAVAILABLE') {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new StorageError(code);
  }
  // Schemas validate only: never return Zod's reconstructed objects. In
  // particular its record clone drops a legitimate __proto__ rule-time key.
  // No schema in this module transforms/coerces/defaults the input.
  return /** @type {z.infer<T>} */ (value);
}
