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
import { families, parse, nameSchema } from '../../feature-flag-service/storage/contracts.js';
import {
  createManagementHttp, createCondition, matchCondition, body, emptyBody,
  query, respond, fail, uuid,
} from './http.js';
/** @import { Dependencies, Options, Session } from './http.js' */
/** @param {Session} s @param {string} name */
export async function readNamedDefinition(s, name) {
  const result = await s.call('readDefinition', { contractVersion: '1', name });
  if (result.name !== name) {
    fail('STORAGE_UNAVAILABLE');
  }
  return result;
}
/** @param {Dependencies} dependencies @param {Options} [options] */
export default function DefinitionsController(dependencies, options) {
  const http = createManagementHttp(dependencies, options);
  const create = http.handler('createFlagDefinitionV1', async (s) => {
    query(s.context, []);
    const raw = body(s.context, z.record(z.unknown()));
    const imported = Object.hasOwn(raw, 'migration');
    if (imported && Object.keys(raw).some((k) => !['definition', 'migration'].includes(k))) {
      fail('INVALID_REQUEST');
    }
    const definition = parse(
      families.createDefinition.request.shape.p_request.shape.definition,
      imported ? raw.definition : raw,
      'INVALID_REQUEST',
    );
    const parsedMigration = imported
      ? parse(families.createDefinition.request.shape.p_request.shape.migration.unwrap(), raw.migration, 'INVALID_REQUEST')
      : undefined;
    const migration = parsedMigration
      ? { ...parsedMigration, importId: uuid(parsedMigration.importId) } : undefined;
    await s.authorize(imported ? 'import.definition' : 'definition.create', [definition.name]);
    const result = await s.call('createDefinition', {
      ...s.audit(),
      definition,
      condition: createCondition(s.context),
      ...(migration ? { migration } : {}),
    });
    if (result.record.name !== definition.name || result.record.type !== definition.type) {
      fail('STORAGE_UNAVAILABLE');
    }
    if (migration) {
      if (!result.receipt || result.receipt.flagId !== result.record.flagId
        || result.receipt.resultEtag !== result.record.etag || result.receipt.parent
        || result.receipt.importId !== migration.importId
        || result.receipt.manifestDigest !== migration.manifestDigest
        || result.receipt.sourceRecordDigest !== migration.sourceRecordDigest) {
        fail('STORAGE_UNAVAILABLE');
      }
      return respond(
        { definition: result.record, receipt: result.receipt },
        result.status === 'resumed' ? 200 : 201,
        { ETag: result.record.etag, 'X-FF-Receipt': result.receipt.receiptId },
      );
    }
    if (result.status !== 'ok' || result.receipt) {
      fail('STORAGE_UNAVAILABLE');
    }
    return respond(result.record, 201, { ETag: result.record.etag });
  });
  const get = http.handler('getFlagDefinitionV1', async (s) => {
    emptyBody(s.context);
    query(s.context, []);
    const name = parse(nameSchema, s.context.params.name, 'INVALID_REQUEST');
    await s.authorize('management.inspect', [name]);
    const definition = await readNamedDefinition(s, name);
    return respond(definition, 200, { ETag: definition.etag });
  });
  const patch = http.handler('patchFlagDefinitionV1', async (s) => {
    query(s.context, []);
    const name = parse(nameSchema, s.context.params.name, 'INVALID_REQUEST');
    const patchData = body(s.context, families.editDefinition.request.shape.p_request.shape.patch);
    if (Object.keys(patchData).some((key) => key !== 'disabled')) {
      await s.authorize('definition.edit', [name]);
    }
    if (patchData.disabled !== undefined) {
      await s.authorize(patchData.disabled ? 'definition.disable' : 'definition.enable', [name]);
    }
    const condition = matchCondition(s.context);
    const audit = s.audit();
    const prior = await readNamedDefinition(s, name);
    const result = await s.call('editDefinition', {
      ...audit, name, flagId: uuid(prior.flagId), condition, patch: patchData,
    });
    if (result.record.flagId !== prior.flagId || result.record.name !== name) {
      fail('STORAGE_UNAVAILABLE');
    }
    return respond(result.record, 200, { ETag: result.record.etag });
  });
  const remove = http.handler('deleteFlagDefinitionV1', async (s) => {
    emptyBody(s.context);
    query(s.context, []);
    const name = parse(nameSchema, s.context.params.name, 'INVALID_REQUEST');
    await s.authorize('definition.delete', [name]);
    const condition = matchCondition(s.context);
    const audit = s.audit();
    const prior = await readNamedDefinition(s, name);
    const result = await s.call('deleteDefinition', {
      ...audit, name, flagId: uuid(prior.flagId), condition,
    });
    if (result.record.deletedId !== prior.flagId) {
      fail('STORAGE_UNAVAILABLE');
    }
    return respond(result.record);
  });
  const list = http.handler('listFlagDefinitionsV1', async (s) => {
    emptyBody(s.context);
    const values = query(s.context, ['limit', 'cursor', 'prefix', 'groupId', 'owner', 'neverRequested', 'notRequestedSince']);
    await s.authorize('management.inspect');
    const filters = { ...values };
    delete filters.limit;
    delete filters.cursor;
    /** @type {Record<string,unknown>} */
    const normalized = { ...filters };
    if (filters.groupId !== undefined) {
      normalized.groupId = uuid(filters.groupId);
    }
    if (filters.neverRequested !== undefined) {
      if (!['true', 'false'].includes(filters.neverRequested)) {
        fail('INVALID_REQUEST');
      }
      normalized.neverRequested = filters.neverRequested === 'true';
    }
    return respond(await s.page('listDefinitions', normalized, values));
  });
  return Object.freeze({
    create, get, patch, remove, list,
  });
}
