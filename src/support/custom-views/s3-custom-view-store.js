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

import { createHash, randomUUID } from 'crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { hasText, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';

const MAX_DEFINITION_BYTES = 1024 * 1024;
const MAX_CATALOG_BYTES = 5 * 1024 * 1024;
const MAX_VIEWS = 1000;
const MAX_USER_VIEWS = 100;
const MAX_VIEW_METADATA_BYTES = 3072;
const MAX_RECEIPT_BYTES = 384;
const MAX_COMMIT_ATTEMPTS = 4;
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const MIGRATION_RECEIPT_TTL_MS = 30 * RECEIPT_TTL_MS;
const MAX_RECEIPTS = 4096;
const MAX_USER_RECEIPTS = 512;

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function stableViewId(orgId, userId, creationKey) {
  const bytes = createHash('sha1')
    .update(Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex'))
    .update(JSON.stringify(['custom-view', orgId, userId, creationKey]))
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] % 16) + 0x50;
  bytes[8] = (bytes[8] % 64) + 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export class CustomViewStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CustomViewStoreError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new CustomViewStoreError(code, message);
}

function serialize(value, maximum) {
  const body = JSON.stringify(value);
  if (body === undefined) {
    fail('INVALID_JSON', 'A JSON definition is required');
  }
  if (Buffer.byteLength(body, 'utf8') > maximum) {
    fail('SIZE_LIMIT', 'Custom View storage size limit exceeded');
  }
  return body;
}

function normalizedName(name) {
  if (!hasText(name) || !name.trim()) {
    fail('INVALID_NAME', 'A Custom View name is required');
  }
  if (Buffer.byteLength(JSON.stringify(name), 'utf8') - 2 > 200) {
    fail('INVALID_NAME', 'A Custom View name must contain at most 200 JSON-encoded UTF-8 bytes');
  }
  return name.trim().toLowerCase();
}

function checkName(catalog, name, id) {
  const normalized = normalizedName(name);
  if (Object.values(catalog.views).some((view) => (
    view.id !== id && normalizedName(view.name) === normalized
  ))) {
    fail('NAME_CONFLICT', 'A Custom View with that name already exists');
  }
}

function canRead(view, userId) {
  return view.ownerId === userId || view.visibility === 'org';
}

function summary(view, userId, favorites) {
  return {
    id: view.id,
    name: view.name,
    description: view.description,
    ownerId: view.ownerId,
    ...(view.ownerName && { ownerName: view.ownerName }),
    visibility: view.visibility,
    revision: view.revision,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    isStarred: favorites.has(view.id),
    canEdit: view.ownerId === userId,
    canDelete: view.ownerId === userId,
    canManageSharing: view.ownerId === userId,
    canDuplicate: true,
  };
}

/**
 * The caller must authorize org access and bind userId to the verified IMS subject.
 * These object permissions do not replace the API's org/LLMO capability checks.
 * The definition is opaque JSON; ownership and access live only in the catalog.
 */
export default function createCustomViewStore(s3, bucket, { orgId, userId, ownerName }) {
  if (!hasText(bucket) || !bucket.trim()) {
    fail('NOT_CONFIGURED', 'S3_DASHBOARDS_BUCKET is not configured');
  }
  if (!hasText(orgId) || !orgId.trim() || !hasText(userId) || !userId.trim()) {
    fail('INVALID_SCOPE', 'An organization and authenticated user are required');
  }
  const prefix = `orgs/${encodeURIComponent(orgId)}`;
  const userPrefix = `${prefix}/users/${encodeURIComponent(userId)}`;
  const catalogKey = `${prefix}/catalog.json`;
  const favoritesPrefix = `${userPrefix}/favorites/`;
  const userIdHash = hash(userId);
  const creationsPrefix = `${prefix}/creations/${userIdHash}/`;

  async function read(key) {
    try {
      const response = await s3.s3Client.send(new s3.GetObjectCommand({
        Bucket: bucket, Key: key,
      }));
      if (!hasText(response.ETag)) {
        throw new Error('S3 Custom View response is missing its ETag');
      }
      return {
        value: JSON.parse(await response.Body.transformToString()),
        etag: response.ETag,
      };
    } catch (error) {
      if (error.name === 'NoSuchKey') {
        return null;
      }
      throw error;
    }
  }

  async function catalogSnapshot() {
    const stored = await read(catalogKey);
    return stored ?? { value: { views: {} }, etag: null };
  }

  function accessibleView(catalog, id, revision, ownerOnly = false) {
    const view = Object.hasOwn(catalog.views, id) ? catalog.views[id] : null;
    if (!view || !canRead(view, userId)) {
      fail('NOT_FOUND', 'Custom View not found');
    }
    if (ownerOnly && view.ownerId !== userId) {
      fail('FORBIDDEN', 'Only the owner can change this Custom View');
    }
    if (ownerOnly && (!hasText(revision) || !revision.trim())) {
      fail('REVISION_REQUIRED', 'The current Custom View revision is required');
    }
    if (revision !== undefined && revision !== view.revision) {
      fail('REVISION_CONFLICT', 'The Custom View changed; reload before saving');
    }
    return view;
  }

  async function put(key, body, condition) {
    return s3.s3Client.send(new s3.PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: 'application/json',
      ...condition,
    }));
  }

  async function commit(transform) {
    for (let attempt = 0; attempt < MAX_COMMIT_ATTEMPTS; attempt += 1) {
      // Each retry rechecks names, permissions, and per-view revisions against fresh metadata.
      // eslint-disable-next-line no-await-in-loop
      const { value: catalog, etag } = await catalogSnapshot();
      const receipts = Object.fromEntries(Object.entries(catalog.receipts ?? {})
        .filter(([, receipt]) => receipt.expiresAt > Date.now()));
      try {
        // Spill only committed IDs; new IDs stay in this CAS so failed saves cannot retire them.
        // eslint-disable-next-line no-await-in-loop
        await Promise.all(Object.entries(catalog.creations ?? {}).map(async ([id, creator]) => {
          try {
            await put(`${prefix}/creations/${creator}/${id}.json`, JSON.stringify({ viewId: id }), {
              IfNoneMatch: '*',
            });
          } catch (error) {
            if (error.name !== 'PreconditionFailed') {
              throw error;
            }
          }
        }));
        // eslint-disable-next-line no-await-in-loop
        const { catalog: updated, result, unchanged } = await transform({
          ...catalog, receipts, creations: {},
        });
        if (unchanged) {
          return result;
        }
        const body = serialize(updated, MAX_CATALOG_BYTES);
        // Publishing the pointer is the commit point; uploaded definitions alone are not visible.
        // eslint-disable-next-line no-await-in-loop
        await put(catalogKey, body, etag ? { IfMatch: etag } : { IfNoneMatch: '*' });
        return result;
      } catch (error) {
        if (error.name !== 'PreconditionFailed' && error.name !== 'ConditionalRequestConflict') {
          throw error;
        }
        if (attempt + 1 < MAX_COMMIT_ATTEMPTS) {
          // eslint-disable-next-line no-await-in-loop
          await delay((5 + Math.floor(Math.random() * 20)) * (attempt + 1));
        }
      }
    }
    return fail('CATALOG_CONFLICT', 'Custom Views are busy; retry the operation');
  }

  async function listedIds(keyPrefix) {
    const ids = new Set();
    let continuationToken;
    do {
      // eslint-disable-next-line no-await-in-loop
      const page = await s3.s3Client.send(new s3.ListObjectsV2Command({
        Bucket: bucket,
        Prefix: keyPrefix,
        ContinuationToken: continuationToken,
      }));
      for (const object of page.Contents ?? []) {
        if (object.Key.startsWith(keyPrefix) && object.Key.endsWith('.json')) {
          ids.add(object.Key.slice(keyPrefix.length, -5));
        }
      }
      if (page.IsTruncated && !hasText(page.NextContinuationToken)) {
        throw new Error('S3 Custom View listing pagination token is missing');
      }
      continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (continuationToken);
    return ids;
  }

  const favorites = () => listedIds(favoritesPrefix);

  async function list({
    cursor, limit = 100, filter = 'all', search = '',
  } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100
      || !['all', 'mine', 'shared', 'starred'].includes(filter)
      || typeof search !== 'string' || (cursor !== undefined && typeof cursor !== 'string')) {
      fail('INVALID_LIST_OPTIONS', 'Invalid Custom View list options');
    }
    // Read the catalog before markers so a concurrent spill cannot hide a committed identity.
    const { value: catalog } = await catalogSnapshot();
    const [starred, usedCreationIds] = await Promise.all([
      favorites(), listedIds(creationsPrefix),
    ]);
    Object.entries(catalog.creations ?? {}).forEach(([id, creator]) => {
      if (creator === userIdHash) {
        usedCreationIds.add(id);
      }
    });
    const needle = search.trim().toLowerCase();
    const views = Object.values(catalog.views).filter((view) => (
      canRead(view, userId)
      && (filter !== 'mine' || view.ownerId === userId)
      && (filter !== 'shared' || view.ownerId !== userId)
      && (filter !== 'starred' || starred.has(view.id))
      && (!cursor || view.id > cursor)
      && (!needle || view.name.toLowerCase().includes(needle)
        || view.description.toLowerCase().includes(needle))
    )).sort((a, b) => (a.id > b.id ? 1 : -1));
    const items = views.slice(0, limit).map((view) => summary(view, userId, starred));
    return {
      items,
      nextCursor: views.length > limit ? items.at(-1).id : null,
      usedCreationIds: [...usedCreationIds].sort(),
    };
  }

  async function get(id) {
    const { value: catalog } = await catalogSnapshot();
    const view = accessibleView(catalog, id);
    const [stored, starred] = await Promise.all([read(view.definitionKey), favorites()]);
    if (!stored) {
      throw new Error('Committed Custom View definition is missing');
    }
    return { ...summary(view, userId, starred), definition: stored.value };
  }

  async function batch(operations, {
    idempotencyKey, migrationId, recordReceipt = true,
  } = {}) {
    if (!Array.isArray(operations) || operations.length < 1 || operations.length > 2
      || operations.some((operation) => !operation || typeof operation !== 'object')) {
      fail('INVALID_BATCH', 'Provide one or two create/replace operations');
    }
    if (recordReceipt && (!hasText(idempotencyKey) || !idempotencyKey.trim()
      || idempotencyKey.length > 128)) {
      fail('IDEMPOTENCY_REQUIRED', 'Idempotency-Key must contain 1 to 128 characters');
    }
    if (migrationId !== undefined && (!hasText(migrationId) || migrationId.length > 128
      || operations.length !== 1 || operations[0].id !== undefined)) {
      fail('INVALID_BATCH', 'Migration requires one create and a stable local view ID');
    }
    const entries = operations.map((operation) => {
      const {
        id, creationKey, nameConflict, name, description = '', definition, revision, visibility,
      } = operation;
      if (id !== undefined && !isValidUUID(id)) {
        fail('INVALID_BATCH', 'Replacement IDs must be UUIDs');
      }
      if (creationKey !== undefined && (!hasText(creationKey) || !creationKey.trim()
        || creationKey.length > 128 || id !== undefined || revision !== undefined)) {
        fail('INVALID_BATCH', 'creationKey requires 1 to 128 characters and no id or revision');
      }
      if (nameConflict !== undefined && (nameConflict !== 'number' || id !== undefined)) {
        fail('INVALID_BATCH', 'nameConflict must be number and is only supported on creates');
      }
      normalizedName(name);
      if (typeof description !== 'string') {
        fail('INVALID_DESCRIPTION', 'Custom View description must be text');
      }
      if (Buffer.byteLength(JSON.stringify(description), 'utf8') - 2 > 2000) {
        fail('INVALID_DESCRIPTION', 'A Custom View description must contain at most 2000 JSON-encoded UTF-8 bytes');
      }
      if (visibility !== undefined && !['private', 'org'].includes(visibility)) {
        fail('INVALID_VISIBILITY', 'Custom View visibility must be private or org');
      }
      return {
        id: id ?? (creationKey === undefined
          ? randomUUID() : stableViewId(orgId, userId, creationKey)),
        creating: id === undefined,
        creationKey,
        nameConflict,
        name,
        description,
        body: serialize(definition, MAX_DEFINITION_BYTES),
        revision,
        visibility,
        nextRevision: randomUUID(),
        staged: false,
      };
    });
    if (new Set(entries.map((entry) => entry.id)).size !== entries.length) {
      fail('INVALID_BATCH', 'A batch cannot replace the same view twice');
    }
    const receiptKey = hash(JSON.stringify([userId, migrationId ? 'migration' : 'operation',
      migrationId ?? idempotencyKey]));
    const requestHash = hash(JSON.stringify(operations, (key, value) => (
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map((name) => [name, value[name]]))
        : value
    )));
    const starred = await favorites();
    return commit(async (catalog) => {
      const receipt = recordReceipt ? catalog.receipts[receiptKey] : undefined;
      if (receipt) {
        if (receipt.requestHash !== requestHash) {
          fail('IDEMPOTENCY_CONFLICT', 'Idempotency-Key was already used with different content');
        }
        if (receipt.viewIds.some((id) => !Object.hasOwn(catalog.views, id))) {
          fail('IDEMPOTENCY_GONE', 'The previously created Custom View was deleted');
        }
        const result = await Promise.all(receipt.viewIds.map(async (id) => {
          const existingView = accessibleView(catalog, id);
          const stored = await read(existingView.definitionKey);
          if (!stored) {
            throw new Error('Committed Custom View definition is missing');
          }
          return { ...summary(existingView, userId, starred), definition: stored.value };
        }));
        return {
          unchanged: true,
          result,
        };
      }
      const reused = await Promise.all(entries.map(async (entry) => entry.creating
        && (Object.hasOwn(catalog.views, entry.id)
          || (entry.creationKey !== undefined
            && await read(`${creationsPrefix}${entry.id}.json`) !== null))));
      if (reused.some(Boolean)) {
        fail('REVISION_CONFLICT', 'Custom View changed; reload before saving');
      }
      const receipts = Object.values(catalog.receipts);
      if (recordReceipt && (receipts.length >= MAX_RECEIPTS
        || receipts.filter((item) => item.userIdHash === userIdHash).length >= MAX_USER_RECEIPTS)) {
        fail('RECEIPT_LIMIT', 'The Custom View operation receipt limit has been reached');
      }
      const creating = entries.filter((entry) => entry.creating).length;
      if (Object.keys(catalog.views).length + creating > MAX_VIEWS) {
        fail('VIEW_LIMIT', 'The organization Custom View limit has been reached');
      }
      if (Object.values(catalog.views).filter((view) => view.ownerId === userId).length
        + creating > MAX_USER_VIEWS) {
        fail('VIEW_LIMIT', 'Your personal Custom View limit has been reached');
      }
      const creations = { ...catalog.creations };
      for (const entry of entries.filter((item) => item.creationKey !== undefined)) {
        creations[entry.id] = userIdHash;
      }
      const timestamp = new Date().toISOString();
      const views = { ...catalog.views };
      for (const entry of entries) {
        const existing = entry.creating ? null
          : accessibleView(catalog, entry.id, entry.revision, true);
        views[entry.id] = {
          id: entry.id,
          name: entry.name.trim(),
          description: entry.description,
          ownerId: existing?.ownerId ?? userId,
          ...((existing?.ownerName ?? ownerName)
            && { ownerName: existing?.ownerName ?? ownerName }),
          visibility: entry.visibility ?? existing?.visibility ?? 'private',
          revision: entry.nextRevision,
          definitionKey: `${userPrefix}/views/${entry.id}`
            + `/revisions/${entry.nextRevision}.json`,
          createdAt: existing?.createdAt ?? timestamp,
          updatedAt: timestamp,
        };
        serialize({ [entry.id]: views[entry.id] }, MAX_VIEW_METADATA_BYTES);
      }
      const numbered = entries.filter((entry) => entry.nameConflict === 'number')
        .sort((a, b) => a.id.localeCompare(b.id));
      const numberedIds = new Set(numbered.map((entry) => entry.id));
      const names = new Set(Object.values(views).filter((view) => !numberedIds.has(view.id))
        .map((view) => normalizedName(view.name)));
      for (const entry of numbered) {
        const base = views[entry.id].name;
        let number = 2;
        while (names.has(normalizedName(views[entry.id].name))) {
          views[entry.id].name = `${base} (${number})`;
          number += 1;
        }
        names.add(normalizedName(views[entry.id].name));
      }
      for (const entry of entries) {
        checkName({ views }, views[entry.id].name, entry.id);
        serialize({ [entry.id]: views[entry.id] }, MAX_VIEW_METADATA_BYTES);
      }
      const nextReceipt = {
        userIdHash,
        viewIds: entries.map((entry) => entry.id),
        requestHash,
        expiresAt: Date.now() + (migrationId ? MIGRATION_RECEIPT_TTL_MS : RECEIPT_TTL_MS),
      };
      if (recordReceipt) {
        serialize({ [receiptKey]: nextReceipt }, MAX_RECEIPT_BYTES);
      }
      const updated = {
        ...catalog,
        views,
        creations,
        ...(recordReceipt && {
          receipts: {
            ...catalog.receipts,
            [receiptKey]: nextReceipt,
          },
        }),
      };
      serialize(updated, MAX_CATALOG_BYTES);
      for (const entry of entries) {
        if (!entry.staged) {
          // eslint-disable-next-line no-await-in-loop
          await put(views[entry.id].definitionKey, entry.body, { IfNoneMatch: '*' });
          entry.staged = true;
        }
      }
      return {
        catalog: updated,
        result: entries.map((entry) => ({
          ...summary(views[entry.id], userId, starred), definition: JSON.parse(entry.body),
        })),
      };
    });
  }

  async function remove(id, revision) {
    return commit((catalog) => {
      accessibleView(catalog, id, revision, true);
      const views = { ...catalog.views };
      delete views[id];
      // Keep immutable revisions for recovery; cleanup must never expire live pointers.
      return { catalog: { ...catalog, views } };
    });
  }

  async function setStarred(id, starred) {
    if (typeof starred !== 'boolean') {
      fail('INVALID_FAVORITE', 'Favorite state must be a boolean');
    }
    const { value: catalog } = await catalogSnapshot();
    accessibleView(catalog, id);
    const key = `${favoritesPrefix}${id}.json`;
    if (starred) {
      await put(key, JSON.stringify({ viewId: id }));
    } else {
      await s3.s3Client.send(new s3.DeleteObjectCommand({ Bucket: bucket, Key: key }));
    }
    // Favorite references are always filtered against current catalog access when read.
  }

  return {
    list,
    get,
    create: async ({ idempotencyKey, migrationId, ...data }) => (
      await batch([data], { idempotencyKey, migrationId })
    )[0],
    replace: async (id, data) => (
      await batch([{ ...data, id }], { recordReceipt: false })
    )[0],
    batch,
    remove,
    setStarred,
  };
}
