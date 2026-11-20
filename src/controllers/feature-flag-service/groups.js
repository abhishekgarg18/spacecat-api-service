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
import { families } from '../../feature-flag-service/storage/contracts.js';
import {
  createManagementHttp, body, emptyBody, query, condition, createCondition,
  matchCondition, respond, fail, uuid,
} from './http.js';
/** @import { Dependencies, Options, Session } from './http.js' */
/** @param {Dependencies} dependencies @param {Options} [options] */
export default function GroupsController(dependencies, options) {
  const http = createManagementHttp(dependencies, options);
  const create = http.handler('createFlagGroupV1', async (s) => {
    query(s.context, []);
    const group = body(s.context, families.createGroup.request.shape.p_request.shape.group);
    await s.authorize('group.manage');
    const result = await s.call('createGroup', { ...s.audit(), group, condition: createCondition(s.context) });
    return respond(result.record, 201, { ETag: result.record.etag });
  });
  const get = http.handler('getFlagGroupV1', async (s) => {
    emptyBody(s.context);
    query(s.context, []);
    const groupId = uuid(s.context.params.groupId);
    await s.authorize('management.inspect');
    const result = await s.call('readGroup', { contractVersion: '1', groupId });
    if (uuid(result.groupId) !== groupId) {
      fail('STORAGE_UNAVAILABLE');
    }
    return respond(result, 200, { ETag: result.etag });
  });
  const patch = http.handler('patchFlagGroupV1', async (s) => {
    query(s.context, []);
    const groupId = uuid(s.context.params.groupId);
    const patchData = body(s.context, families.editGroup.request.shape.p_request.shape.patch);
    await s.authorize('group.manage');
    const result = await s.call('editGroup', {
      ...s.audit(), groupId, patch: patchData, condition: matchCondition(s.context),
    });
    if (uuid(result.record.groupId) !== groupId) {
      fail('STORAGE_UNAVAILABLE');
    }
    return respond(result.record, 200, { ETag: result.record.etag });
  });
  const remove = http.handler('deleteFlagGroupV1', async (s) => {
    emptyBody(s.context);
    query(s.context, []);
    const groupId = uuid(s.context.params.groupId);
    await s.authorize('group.manage');
    const result = await s.call('deleteGroup', { ...s.audit(), groupId, condition: matchCondition(s.context) });
    if (uuid(result.record.deletedId) !== groupId) {
      fail('STORAGE_UNAVAILABLE');
    }
    return respond(result.record);
  });
  const list = http.handler('listFlagGroupsV1', async (s) => {
    emptyBody(s.context);
    const values = query(s.context, ['limit', 'cursor', 'kind']);
    await s.authorize('management.inspect');
    return respond(await s.page('listGroups', values.kind === undefined ? {} : { kind: values.kind }, values));
  });
  const members = http.handler('listFlagGroupMembersV1', async (s) => {
    emptyBody(s.context);
    const values = query(s.context, ['limit', 'cursor']);
    await s.authorize('management.inspect');
    return respond(await s.page('listMembers', { groupId: uuid(s.context.params.groupId) }, values));
  });
  /** @param {boolean} present @param {boolean} brand */
  function member(present, brand) {
    return http.handler(`${present ? 'put' : 'delete'}${brand ? 'Brand' : 'Organization'}FlagGroupMemberV1`, async (s) => {
      emptyBody(s.context);
      query(s.context, []);
      const groupId = uuid(s.context.params.groupId);
      const target = {
        organizationId: uuid(s.context.params.organizationId),
        ...(brand ? { brandId: uuid(s.context.params.brandId) } : {}),
      };
      await s.authorize('group.manage');
      const match = condition(s.context, present ? 'either' : 'match');
      const audit = s.audit();
      if (typeof dependencies.resolveTargetResources !== 'function') {
        fail('APPROVAL_REQUIRED');
      }
      await s.wait(() => dependencies.resolveTargetResources(s.principal, target));
      const group = await s.call('readGroup', { contractVersion: '1', groupId });
      if (uuid(group.groupId) !== groupId) {
        fail('STORAGE_UNAVAILABLE');
      }
      if (group.kind !== (brand ? 'brand' : 'organization')) {
        fail('INVALID_REQUEST');
      }
      const result = await s.call('writeMember', {
        ...audit, groupId, target, present, condition: match,
      });
      if (uuid(result.member.groupId) !== groupId
        || uuid(result.member.target.organizationId) !== target.organizationId
        || result.member.target.brandId?.toLowerCase() !== target.brandId
        || result.member.present !== present) {
        fail('STORAGE_UNAVAILABLE');
      }
      return respond(result.member, 200, { ETag: result.member.etag });
    });
  }
  return Object.freeze({
    create,
    get,
    patch,
    remove,
    list,
    members,
    putOrganization: member(true, false),
    deleteOrganization: member(false, false),
    putBrand: member(true, true),
    deleteBrand: member(false, true),
  });
}
