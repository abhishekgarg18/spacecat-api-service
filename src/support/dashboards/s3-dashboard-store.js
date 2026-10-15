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

import { randomUUID } from 'crypto';

const ETAG = Symbol('dashboardETag');
const MAX_BYTES = 1024 * 1024;
const MAX_TILES = 100;
const MAX_DASHBOARDS = 1000;
const MAX_OWNER_DASHBOARDS = 100;
const READ_CONCURRENCY = 10;

export class DashboardStoreError extends Error {
  constructor(message, status = 400, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function getRevision(dashboard) {
  return dashboard[ETAG];
}

export function validShares(shares) {
  return Array.isArray(shares) && shares.every((share) => share
    && typeof share.userId === 'string' && share.userId.trim()
    && ['viewer', 'editor'].includes(share.role));
}

export function validatePatch(patch) {
  if (patch.name !== undefined
    && (typeof patch.name !== 'string' || !patch.name.trim() || patch.name.length > 200)) {
    throw new DashboardStoreError('name must be a non-empty string of at most 200 characters');
  }
  if (patch.description !== undefined
    && (typeof patch.description !== 'string' || patch.description.length > 2000)) {
    throw new DashboardStoreError('description must be a string of at most 2000 characters');
  }
  if (patch.visibility !== undefined && !['private', 'org'].includes(patch.visibility)) {
    throw new DashboardStoreError('visibility must be private or org');
  }
  if (patch.sharedWith !== undefined && !validShares(patch.sharedWith)) {
    throw new DashboardStoreError('sharedWith must contain userId and viewer/editor role entries');
  }
  for (const field of ['controls', 'sections', 'tiles']) {
    if (patch[field] !== undefined && (!Array.isArray(patch[field])
      || patch[field].some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry)))) {
      throw new DashboardStoreError(`${field} must be an array of objects`);
    }
  }
}

function validRecord(dashboard, orgId, id) {
  return dashboard && dashboard.id === id && dashboard.orgId === orgId
    && typeof dashboard.ownerId === 'string' && dashboard.ownerId.trim()
    && typeof dashboard.name === 'string' && dashboard.name.trim()
    && typeof dashboard.description === 'string'
    && ['private', 'org'].includes(dashboard.visibility)
    && validShares(dashboard.sharedWith)
    && Array.isArray(dashboard.tiles) && dashboard.tiles.every((tile) => tile && typeof tile.id === 'string')
    && Array.isArray(dashboard.controls) && Array.isArray(dashboard.sections)
    && Array.isArray(dashboard.starredBy) && dashboard.starredBy.every((idValue) => typeof idValue === 'string')
    && typeof dashboard.updatedAt === 'string' && !Number.isNaN(Date.parse(dashboard.updatedAt));
}

function dashboardKey(orgId, id) {
  return `dashboards/${orgId}/${id}.json`;
}

function starKey(orgId, userId, id) {
  return `dashboard-stars/${orgId}/${encodeURIComponent(userId)}/${id}.json`;
}

async function send(s3, command, conditional = false) {
  try {
    return await s3.s3Client.send(command);
  } catch (error) {
    if ((conditional && error.name === 'NoSuchKey')
      || ['PreconditionFailed', 'ConditionalRequestConflict'].includes(error.name)
      || [409, 412].includes(error.$metadata?.httpStatusCode)) {
      throw new DashboardStoreError('Dashboard changed concurrently; reload and retry', 409, 'dashboard_revision_conflict');
    }
    throw error;
  }
}

async function read(s3, bucket, key) {
  try {
    return await send(s3, new s3.GetObjectCommand({ Bucket: bucket, Key: key }));
  } catch (error) {
    if (error.name === 'NoSuchKey') {
      return null;
    }
    throw error;
  }
}

async function s3Get(s3, bucket, orgId, id, log = console) {
  const response = await read(s3, bucket, dashboardKey(orgId, id));
  if (!response) {
    return null;
  }
  const body = await response.Body.transformToString();
  let dashboard;
  try {
    dashboard = JSON.parse(body);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    log.warn('[dashboards] Ignoring invalid JSON record', { id });
    return null;
  }
  if (!validRecord(dashboard, orgId, id) || Buffer.byteLength(body) > MAX_BYTES) {
    log.warn('[dashboards] Ignoring invalid dashboard record', { id });
    return null;
  }
  if (!response.ETag) {
    throw new Error('Dashboard S3 response is missing its ETag');
  }
  Object.defineProperty(dashboard, ETAG, { value: response.ETag });
  return dashboard;
}

async function s3Put(s3, bucket, dashboard, expectedETag) {
  validatePatch(dashboard);
  const body = JSON.stringify(dashboard);
  if (Buffer.byteLength(body) > MAX_BYTES || dashboard.tiles.length > MAX_TILES) {
    throw new DashboardStoreError('Dashboards are limited to 1 MiB and 100 tiles', 413);
  }
  await send(s3, new s3.PutObjectCommand({
    Bucket: bucket,
    Key: dashboardKey(dashboard.orgId, dashboard.id),
    Body: body,
    ContentType: 'application/json',
    ...(expectedETag ? { IfMatch: expectedETag } : { IfNoneMatch: '*' }),
  }), Boolean(expectedETag));
  return dashboard;
}

async function listKeys(s3, bucket, orgId, log = console) {
  const prefix = `dashboards/${orgId}/`;
  const keys = [];
  let continuationToken;
  do {
    // eslint-disable-next-line no-await-in-loop
    const response = await send(s3, new s3.ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefix,
      MaxKeys: 1000,
      ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
    }));
    keys.push(...(response.Contents ?? []).map(({ Key }) => Key)
      .filter((key) => key.startsWith(prefix) && key.endsWith('.json')));
    if (keys.length >= MAX_DASHBOARDS) {
      if (keys.length > MAX_DASHBOARDS || response.IsTruncated) {
        log.warn('[dashboards] Dashboard listing truncated at 1000 records', { orgId });
      }
      return keys.slice(0, MAX_DASHBOARDS);
    }
    const next = response.IsTruncated ? response.NextContinuationToken : undefined;
    if (response.IsTruncated && (!next || next === continuationToken)) {
      throw new Error('Dashboard S3 listing returned an invalid continuation token');
    }
    continuationToken = next;
  } while (continuationToken);
  return keys;
}

async function withStar(s3, bucket, dashboard, userId) {
  if (!dashboard || !userId) {
    return dashboard;
  }
  const marker = await read(s3, bucket, starKey(dashboard.orgId, userId, dashboard.id));
  if (marker) {
    const starred = JSON.parse(await marker.Body.transformToString());
    const personalized = { ...dashboard, starredBy: starred ? [userId] : [] };
    Object.defineProperty(personalized, ETAG, { value: getRevision(dashboard) });
    return personalized;
  }
  return dashboard;
}

export async function listDashboards(s3, bucket, {
  orgId, ownerId, filter, search, log,
}) {
  if (search !== undefined && typeof search !== 'string') {
    throw new DashboardStoreError('search must be a string');
  }
  if (filter !== undefined && !['mine', 'shared', 'starred'].includes(filter)) {
    throw new DashboardStoreError('filter must be mine, shared or starred');
  }
  const prefix = `dashboards/${orgId}/`;
  const searchTerm = search?.toLowerCase();
  const keys = await listKeys(s3, bucket, orgId, log);
  const visible = [];
  for (let offset = 0; offset < keys.length; offset += READ_CONCURRENCY) {
    const batchKeys = keys.slice(offset, offset + READ_CONCURRENCY);
    // eslint-disable-next-line no-await-in-loop
    const batch = await Promise.all(batchKeys.map(async (key) => {
      const dashboard = await s3Get(s3, bucket, orgId, key.slice(prefix.length, -5), log);
      if (!dashboard || !(dashboard.ownerId === ownerId
        || dashboard.visibility === 'org'
        || dashboard.sharedWith.some((share) => share.userId === ownerId))) {
        return null;
      }
      if (searchTerm && ![dashboard.name, dashboard.description]
        .some((value) => value.toLowerCase().includes(searchTerm))) {
        return null;
      }
      const summary = { ...dashboard };
      delete summary.tiles;
      delete summary.sections;
      delete summary.controls;
      summary.description = summary.description.slice(0, 200);
      summary.sharedWith = summary.sharedWith.filter((share) => share.userId === ownerId);
      return withStar(s3, bucket, summary, ownerId);
    }));
    visible.push(...batch.filter(Boolean));
  }
  return visible.filter((dashboard) => (
    (filter !== 'mine' || dashboard.ownerId === ownerId)
    && (filter !== 'shared' || dashboard.ownerId !== ownerId)
    && (filter !== 'starred' || dashboard.starredBy.includes(ownerId))
  )).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function getDashboard(s3, bucket, {
  id, orgId, userId, log,
}) {
  return withStar(s3, bucket, await s3Get(s3, bucket, orgId, id, log), userId);
}

export async function createDashboard(s3, bucket, {
  orgId, brandId, ownerId, name, description, visibility, controls, sections = [], tiles = [], log,
}) {
  if ((await listKeys(s3, bucket, orgId, log)).length >= MAX_DASHBOARDS) {
    throw new DashboardStoreError('An organization may contain at most 1000 dashboards', 409, 'dashboard_quota_exceeded');
  }
  const owned = await listDashboards(s3, bucket, {
    orgId, ownerId, filter: 'mine', log,
  });
  if (owned.length >= MAX_OWNER_DASHBOARDS) {
    throw new DashboardStoreError('A user may own at most 100 dashboards per organization', 409, 'dashboard_quota_exceeded');
  }
  const timestamp = new Date().toISOString();
  return s3Put(s3, bucket, {
    id: randomUUID(),
    orgId,
    brandId,
    ownerId,
    name,
    description: description ?? '',
    visibility: visibility ?? 'private',
    sharedWith: [],
    controls: controls ?? [],
    sections,
    tiles,
    starredBy: [],
    createdAt: timestamp,
    updatedAt: timestamp,
    schemaVersion: 1,
  });
}

async function current(s3, bucket, orgId, id, expectedETag) {
  if (!expectedETag) {
    throw new DashboardStoreError('The authorized dashboard revision is required', 500);
  }
  const dashboard = await s3Get(s3, bucket, orgId, id);
  if (dashboard && getRevision(dashboard) !== expectedETag) {
    throw new DashboardStoreError('Dashboard changed concurrently; reload and retry', 409, 'dashboard_revision_conflict');
  }
  return dashboard;
}

export async function updateDashboard(s3, bucket, {
  id, orgId, patch, expectedETag, userId,
}) {
  validatePatch(patch);
  const dashboard = await current(s3, bucket, orgId, id, expectedETag);
  if (!dashboard) {
    return null;
  }
  const updated = await s3Put(s3, bucket, {
    ...dashboard,
    ...patch,
    id,
    orgId,
    brandId: dashboard.brandId,
    updatedAt: new Date().toISOString(),
  }, expectedETag);
  return withStar(s3, bucket, updated, userId);
}

export async function deleteDashboard(s3, bucket, {
  id, orgId, expectedETag,
}) {
  const dashboard = await current(s3, bucket, orgId, id, expectedETag);
  if (!dashboard) {
    return false;
  }
  await send(s3, new s3.DeleteObjectCommand({
    Bucket: bucket, Key: dashboardKey(orgId, id), IfMatch: expectedETag,
  }), true);
  return true;
}

export async function duplicateDashboard(s3, bucket, {
  id, orgId, ownerId, name, expectedETag, log,
}) {
  const source = await current(s3, bucket, orgId, id, expectedETag);
  if (!source) {
    return null;
  }
  return createDashboard(s3, bucket, {
    orgId,
    brandId: source.brandId,
    ownerId,
    name: name ?? `${source.name} (copy)`,
    description: source.description,
    controls: source.controls,
    sections: source.sections,
    log,
    tiles: source.tiles.map((tile) => ({ ...tile, id: randomUUID() })),
  });
}

export async function setStarred(s3, bucket, {
  id, orgId, userId, starred, expectedETag,
}) {
  const dashboard = await current(s3, bucket, orgId, id, expectedETag);
  if (!dashboard) {
    return null;
  }
  // User preferences never write a shared dashboard or resurrect a deleted one.
  await send(s3, new s3.PutObjectCommand({
    Bucket: bucket,
    Key: starKey(orgId, userId, id),
    Body: JSON.stringify(starred),
    ContentType: 'application/json',
  }));
  return { ...dashboard, starredBy: starred ? [userId] : [] };
}

export async function addTile(s3, bucket, {
  id, orgId, tile, expectedETag,
}) {
  const dashboard = await current(s3, bucket, orgId, id, expectedETag);
  if (!dashboard) {
    return null;
  }
  const newTile = { ...tile, id: randomUUID() };
  return {
    dashboard: await s3Put(s3, bucket, {
      ...dashboard, tiles: [...dashboard.tiles, newTile], updatedAt: new Date().toISOString(),
    }, expectedETag),
    tile: newTile,
  };
}

export async function updateTile(s3, bucket, {
  id, orgId, tileId, patch, expectedETag,
}) {
  const dashboard = await current(s3, bucket, orgId, id, expectedETag);
  if (!dashboard || !dashboard.tiles.some((tile) => tile.id === tileId)) {
    return null;
  }
  const tiles = dashboard.tiles.map((tile) => (tile.id === tileId
    ? { ...tile, ...patch, id: tile.id } : tile));
  return {
    dashboard: await s3Put(s3, bucket, {
      ...dashboard, tiles, updatedAt: new Date().toISOString(),
    }, expectedETag),
    tile: tiles.find((tile) => tile.id === tileId),
  };
}

export async function removeTile(s3, bucket, {
  id, orgId, tileId, expectedETag,
}) {
  const dashboard = await current(s3, bucket, orgId, id, expectedETag);
  if (!dashboard || !dashboard.tiles.some((tile) => tile.id === tileId)) {
    return null;
  }
  return s3Put(s3, bucket, {
    ...dashboard,
    tiles: dashboard.tiles.filter((tile) => tile.id !== tileId),
    updatedAt: new Date().toISOString(),
  }, expectedETag);
}
