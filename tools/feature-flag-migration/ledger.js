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
import { createHash } from 'node:crypto';

const STAGES = ['cli', 'ledger', 'inventory', 'export', 'artifact'];
const CODES = [
  'INVALID_INPUT', 'INVALID_LEDGER', 'UNRESOLVED', 'BINDING_UNAVAILABLE', 'ACCESS_BLOCKED',
  'SOURCE_UNAVAILABLE', 'SOURCE_REFUSED', 'INVALID_RESPONSE', 'BINDING_MISMATCH',
  'BYTE_LIMIT', 'PAYLOAD_MISMATCH', 'ROW_INVALID', 'CURSOR_MISMATCH', 'COUNT_MISMATCH',
  'DATASET_MISMATCH', 'VALIDATION_FAILED', 'ARTIFACT_FAILED', 'ARTIFACT_UNKNOWN',
  'ARTIFACT_POLICY', 'ARTIFACT_INTEGRITY', 'ABORTED', 'COMMAND_UNAVAILABLE', 'FAILED',
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const SOURCES = ['stored', 'source', 'runtime', 'owner'];
const ACCESS = ['not_checked', 'complete', 'partial', 'blocked'];

export
const isId = (v) => typeof v === 'string' && UUID.test(v);
export
const isDigest = (v) => typeof v === 'string' && DIGEST.test(v);
export
const isText = (v) => typeof v === 'string' && !v.includes('\0');
export
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Closed domain objects; not a general schema interpreter. */
export function hasKeys(value, required, optional = []) {
  return isObject(value) && required.every((k) => Object.hasOwn(value, k))
    && Object.keys(value).every((k) => required.includes(k) || optional.includes(k));
}

/** Snapshot only the client-derived recovery identity, digest and byte count. */
export function frozenRecoveryRef(value) {
  if (!hasKeys(value, ['allocatedartifactId', 'expectedcontentDigest', 'expectedbyteLength'])) {
    return null;
  }
  const pins = {
    allocatedartifactId: value.allocatedartifactId,
    expectedcontentDigest: value.expectedcontentDigest,
    expectedbyteLength: value.expectedbyteLength,
  };
  if (!isId(pins.allocatedartifactId) || !isDigest(pins.expectedcontentDigest)
    || typeof pins.expectedbyteLength !== 'string'
    || !/^(0|[1-9][0-9]*)$/.test(pins.expectedbyteLength)) { return null; }
  return Object.freeze(pins);
}

/** Deliberately carries no upstream message, response, cause or target. */
export class MigrationError extends Error {
  constructor(stage, code, recoveryRef) {
    super('Migration operation refused');

    this.name = 'MigrationError';

    this.stage = STAGES.includes(stage) ? stage : 'cli';

    this.code = CODES.includes(code) ? code : 'FAILED';

    if (this.stage === 'artifact' && this.code === 'ARTIFACT_UNKNOWN') {
      const pins = frozenRecoveryRef(recoveryRef);
      if (pins) {
        Object.defineProperty(this, 'recoveryRef', { value: pins });
      }
    }
  }
}

export function requireThat(condition, code = 'INVALID_LEDGER', stage = 'ledger') {
  if (!condition) {
    throw new MigrationError(stage, code);
  }
}

export function safeFailure(error) {
  if (!(error instanceof MigrationError)
    || !STAGES.includes(error.stage) || !CODES.includes(error.code)) {
    return Object.freeze({ stage: 'cli', code: 'FAILED' });
  }

  const result = { stage: error.stage, code: error.code };

  if (error.stage === 'artifact' && error.code === 'ARTIFACT_UNKNOWN') {
    const pins = frozenRecoveryRef(error.recoveryRef);
    if (pins) {
      result.recoveryRef = pins;
    }
  }
  return Object.freeze(result);
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Stable reviewed JSON only; never used to reconstruct PostgreSQL row bytes. */
export function stableJson(value, depth = 0) {
  requireThat(depth <= 24);

  if (value === null || typeof value === 'boolean' || isText(value)) {
    return JSON.stringify(value);
  }

  if (typeof value === 'number') {
    requireThat(Number.isFinite(value));

    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return `[${value.map((v) => stableJson(v, depth + 1)).join(',')}]`;
  }

  requireThat(isObject(value));

  const keys = Object.keys(value).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));

  requireThat(keys.every(isText));

  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(value[k], depth + 1)}`).join(',')}}`;
}

export function recordDigest(record) {
  const encoded = stableJson(record);

  requireThat(Buffer.byteLength(encoded) <= 65536);

  return sha256(encoded);
}

function checkReferences(value, keys) {
  requireThat(hasKeys(value, keys) && keys.every((k) => isId(value[k])));
}

export function validateLedger(index) {
  requireThat(hasKeys(index, ['schemaVersion', 'environment', 'sources', 'records']));

  requireThat(index.schemaVersion === '1' && isText(index.environment)
    && index.environment.length > 0 && Array.from(index.environment).length <= 64);

  requireThat(hasKeys(index.sources, SOURCES));

  SOURCES.forEach((key) => {
    const source = index.sources[key];

    requireThat(hasKeys(source, ['status', 'evidenceRef']) && ACCESS.includes(source.status)
      && (source.evidenceRef === null || isId(source.evidenceRef))
      && (source.status !== 'complete' || isId(source.evidenceRef)));
  });

  requireThat(Array.isArray(index.records));

  const seen = new Set();

  index.records.forEach((r) => {
    requireThat(hasKeys(r, ['recordId', 'artifactRef', 'recordDigest', 'review', 'readiness'])
      && isId(r.recordId) && hasKeys(r.artifactRef, ['artifactId', 'contentDigest', 'cipherDigest'])
      && isId(r.artifactRef.artifactId) && isDigest(r.artifactRef.contentDigest)
      && isDigest(r.artifactRef.cipherDigest) && isDigest(r.recordDigest)
      && ['unresolved', 'approved'].includes(r.review)
      && ['blocked', 'import_ready'].includes(r.readiness) && !seen.has(r.recordId));

    requireThat(r.readiness !== 'import_ready' || r.review === 'approved');

    seen.add(r.recordId);
  });

  return index;
}

function validTypedValue(type, v) {
  if (type === 'boolean') {
    return typeof v === 'boolean';
  }

  if (type === 'int') {
    return Number.isSafeInteger(v);
  }

  if (type === 'uint') {
    return Number.isSafeInteger(v) && v >= 0;
  }

  if (type === 'double') {
    return typeof v === 'number' && Number.isFinite(v);
  }

  // JSON Schema maxLength counts Unicode code points, not UTF16 units.

  return type === 'string' && isText(v) && Array.from(v).length <= 4096;
}

export function validateProtectedRecord(record) {
  requireThat(hasKeys(record, ['recordId', 'environment', 'source', 'ownerRef', 'disposition',
    'consumers', 'semantics', 'newContract', 'execution', 'review', 'cleanupOwnerRef']));

  requireThat(isId(record.recordId) && isId(record.ownerRef) && isId(record.cleanupOwnerRef)
    && isText(record.environment) && record.environment.length > 0);

  const s = record.source;

  requireThat(hasKeys(s, ['product', 'flagName', 'sourceIdentityRef'])
    && ['ASO', 'LLMO'].includes(s.product) && isText(s.flagName) && s.flagName.length > 0
    && isId(s.sourceIdentityRef));

  requireThat([null, 'migrate', 'merge', 'retire', 'business_state'].includes(record.disposition));

  requireThat(Array.isArray(record.consumers));

  record.consumers.forEach((c) => {
    requireThat(hasKeys(c, ['repo', 'path', 'commit', 'role', 'contextRef', 'semanticsRef', 'deploymentRef'])
      && isText(c.repo) && c.repo.length > 0 && isText(c.path) && c.path.length > 0
      && typeof c.commit === 'string' && /^[0-9a-f]{40}$/.test(c.commit)
      && ['reader', 'writer', 'guard'].includes(c.role)
      && isId(c.contextRef) && isId(c.semanticsRef)
      && (c.deploymentRef === null || isId(c.deploymentRef)));
  });

  checkReferences(record.semantics, ['contextsRef', 'compoundRef', 'defaultsRef', 'falseRef',
    'absenceRef', 'errorRef', 'cacheLifetimeRef', 'disabledEffectRef', 'prerequisitesRef']);

  checkReferences(record.execution, ['waveRef', 'datesRef', 'sourceArtifactRef', 'canaryRef',
    'rollbackRef', 'drainRef', 'expectedNewStateRef', 'receiptsRef', 'freezeRef']);

  requireThat(hasKeys(record.review, ['status', 'reference'])
    && ['unresolved', 'approved'].includes(record.review.status)
    && (record.review.reference === null || isId(record.review.reference)));

  const n = record.newContract;

  if (n !== null) {
    requireThat(hasKeys(n, ['fullName', 'type', 'defaultValue', 'disabledValue', 'contextRef',
      'authRef', 'mappingRef', 'differencesRef']) && isText(n.fullName)
      && /^[A-Za-z0-9._-]{1,255}$/.test(n.fullName) && !/^\.+$/.test(n.fullName)
      && validTypedValue(n.type, n.defaultValue) && validTypedValue(n.type, n.disabledValue)
      && ['contextRef', 'authRef', 'mappingRef', 'differencesRef'].every((k) => isId(n[k])));
  }

  recordDigest(record);

  return record;
}

/** Review binds the semantic digest and complete approved evidence, never a consumer count. */
export function reviewedRecord(index, entry, record) {
  validateLedger(index);

  validateProtectedRecord(record);

  requireThat(index.records.includes(entry) && entry.recordId === record.recordId
    && entry.recordDigest === recordDigest(record) && record.environment === index.environment);

  requireThat(
    SOURCES.every((k) => index.sources[k].status === 'complete')
    && entry.review === 'approved'
    && record.review.status === 'approved' && isId(record.review.reference)
    && record.disposition !== null
    && record.consumers.every((c) => isId(c.deploymentRef))
    && ((['migrate', 'merge'].includes(record.disposition) && record.newContract !== null)
      || (['retire', 'business_state'].includes(record.disposition) && record.newContract === null)),
    'UNRESOLVED',
  );

  return record;
}

/** Only reviewed migrate/merge records can seed new-store configuration. */
export function importReady(index, entry, record) {
  const reviewed = reviewedRecord(index, entry, record);
  requireThat(
    entry.readiness === 'import_ready'
    && ['migrate', 'merge'].includes(reviewed.disposition) && reviewed.newContract !== null,
    'UNRESOLVED',
  );
  return reviewed;
}

/** Observations never modify source pairs and never turn failed lookup into deletion. */
export async function inspectTarget(row, lookup, signal) {
  if (!lookup) {
    return { status: 'not_checked', evidenceRef: null };
  }

  try {
    const v = await lookup({ organizationId: row[1], brandId: row[2], signal });

    requireThat(hasKeys(v, ['status', 'evidenceRef']) && ['current_pair', 'nonexistent',
      'wrong_owner', 'lookup_unavailable'].includes(v.status)
      && (v.evidenceRef === null || isId(v.evidenceRef))
      && (v.status === 'lookup_unavailable' || isId(v.evidenceRef)));

    return v;
  } catch {
    return { status: 'lookup_unavailable', evidenceRef: null };
  }
}

/** Distinct names only: never download target rows merely to deduplicate names. */
export async function discoverInventory({ environment, inputs }) {
  requireThat(isText(environment) && environment.length > 0
    && hasKeys(inputs, SOURCES), 'INVALID_INPUT', 'inventory');

  const names = new Map();

  const statuses = {};

  for (const kind of SOURCES) {
    const p = inputs[kind];

    requireThat(
      hasKeys(p, ['status', 'evidenceRef', 'sourceIdentityRef', 'names'])
      && ACCESS.includes(p.status) && Array.isArray(p.names)
      && (p.evidenceRef === null || isId(p.evidenceRef))
      && (p.sourceIdentityRef === null || isId(p.sourceIdentityRef))
      && (p.status !== 'complete' || (isId(p.evidenceRef) && isId(p.sourceIdentityRef))),
      'INVALID_INPUT',
      'inventory',
    );

    statuses[kind] = { status: p.status, evidenceRef: p.evidenceRef };

    p.names.forEach((n) => {
      requireThat(hasKeys(n, ['product', 'flagName']) && ['ASO', 'LLMO'].includes(n.product)
        && isText(n.flagName) && n.flagName.length > 0, 'INVALID_INPUT', 'inventory');

      const key = JSON.stringify([n.product, n.flagName]);

      const item = names.get(key) || { ...n, sources: [] };

      if (!item.sources.some((e) => e.kind === kind)) {
        item.sources.push({
          kind, evidenceRef: p.evidenceRef, sourceIdentityRef: p.sourceIdentityRef,
        });
      }

      names.set(key, item);
    });
  }

  const sorted = [...names.values()].sort((a, b) => (
    Buffer.compare(Buffer.from(a.product), Buffer.from(b.product))
    || Buffer.compare(Buffer.from(a.flagName), Buffer.from(b.flagName))));

  return {
    environment,
    status: SOURCES.every((k) => statuses[k].status === 'complete')
      ? 'complete' : 'incomplete',
    sources: statuses,
    names: sorted,
  };
}
