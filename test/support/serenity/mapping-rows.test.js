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

import { expect } from 'chai';
import sinon from 'sinon';
import { rejects } from 'node:assert/strict';
import esmock from 'esmock';

import {
  upsertMappingRow, tombstoneMappingRow, tombstoneAllForBrand, linkSiteToLiveRows,
  linkSiteToRow, projectsForSite, relinkSiteForRows, liveSliceHeldByOtherProject,
} from '../../../src/support/serenity/mapping-rows.js';

const BRAND = 'brand-1';
const SLICE = {
  brandId: BRAND, semrushProjectId: 'proj-1', geoTargetId: 2840, languageCode: 'en',
};

function fakeRow({ deletedAt, siteId } = {}) {
  return {
    getDeletedAt: sinon.stub().returns(deletedAt),
    setDeletedAt: sinon.stub(),
    getSiteId: sinon.stub().returns(siteId),
    setSiteId: sinon.stub(),
    save: sinon.stub().resolves(),
  };
}

function slicePartialUniqueError() {
  const err = new Error('Failed to create');
  err.cause = {
    code: '23505',
    message: 'duplicate key value violates unique constraint "uq_brand_to_semrush_slice_live"',
  };
  return err;
}

describe('serenity mapping-rows', () => {
  let log;

  beforeEach(() => {
    log = { warn: sinon.spy(), error: sinon.spy(), info: sinon.spy() };
  });

  afterEach(() => sinon.restore());

  describe('upsertMappingRow', () => {
    const workspaceId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const siteId = '22222222-3333-4444-8555-666666666666';
    const otherSiteId = '33333333-4444-4555-8666-777777777777';
    const TARGET = { ...SLICE, workspaceId, siteId };
    let dataAccess;
    let query;

    beforeEach(() => {
      query = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: null, error: null }),
        upsert: sinon.stub().returnsThis(),
        single: sinon.stub().resolves({ data: { id: 'mapping-1' }, error: null }),
      };
      dataAccess = {
        services: { postgrestClient: { from: sinon.stub().returns(query) } },
      };
    });

    it('inserts the project with its workspace and Site in one write', async () => {
      const upper = workspaceId.toUpperCase();
      await upsertMappingRow(dataAccess, { ...TARGET, workspaceId: upper }, log);
      expect(query.eq).to.have.been.calledWith('semrush_project_id', SLICE.semrushProjectId);
      expect(query.upsert).to.have.been.calledOnceWithExactly({
        brand_id: BRAND,
        semrush_project_id: SLICE.semrushProjectId,
        semrush_location_id: SLICE.geoTargetId,
        language: SLICE.languageCode,
        semrush_workspace_id: workspaceId,
        site_id: siteId,
        deleted_at: null,
      }, { onConflict: 'semrush_project_id' });
      expect(log.error).not.to.have.been.called;
    });

    it('restores a tombstone of the same brand, keeping an existing Site link', async () => {
      query.maybeSingle.resolves({
        data: { brand_id: BRAND, site_id: otherSiteId, semrush_workspace_id: workspaceId },
        error: null,
      });
      await upsertMappingRow(dataAccess, TARGET, log);
      expect(query.upsert.firstCall.args[0]).to.include({
        site_id: otherSiteId, semrush_workspace_id: workspaceId, deleted_at: null,
      });
    });

    it('fills the workspace and Site of an existing row that has neither', async () => {
      query.maybeSingle.resolves({
        data: { brand_id: BRAND, site_id: null, semrush_workspace_id: null },
        error: null,
      });
      await upsertMappingRow(dataAccess, TARGET, log);
      expect(query.upsert.firstCall.args[0]).to.include({
        site_id: siteId, semrush_workspace_id: workspaceId,
      });
    });

    it('never moves a project to another brand or another workspace', async () => {
      query.maybeSingle.resolves({
        data: { brand_id: 'brand-2', site_id: siteId, semrush_workspace_id: workspaceId },
        error: null,
      });
      await rejects(upsertMappingRow(dataAccess, TARGET, log), (e) => {
        expect(e.message).to.match(/project reassignment/);
        expect(e).to.include({ status: 409, writeRejected: true });
        return true;
      });
      query.maybeSingle.resolves({
        data: { brand_id: BRAND, site_id: siteId, semrush_workspace_id: '99999999-2222-4333-8444-555555555555' },
        error: null,
      });
      await rejects(upsertMappingRow(dataAccess, TARGET, log), /another workspace/);
      expect(query.upsert).not.to.have.been.called;
      expect(log.error).to.have.been.calledTwice;
    });

    it('compares the recorded workspace case-insensitively', async () => {
      query.maybeSingle.resolves({
        data: { brand_id: BRAND, site_id: siteId, semrush_workspace_id: workspaceId.toUpperCase() },
        error: null,
      });
      await upsertMappingRow(dataAccess, TARGET, log);
      expect(query.upsert).to.have.been.calledOnce;
    });

    it('refuses a write without a resolvable workspace or Site (O7)', async () => {
      for (const bad of [undefined, null, '', 'not-a-uuid']) {
        // eslint-disable-next-line no-await-in-loop
        await rejects(upsertMappingRow(dataAccess, { ...TARGET, workspaceId: bad }, log), (e) => {
          expect(e.status).to.equal(409);
          expect(e.message).to.match(/workspace could not be resolved/);
          return true;
        });
        // eslint-disable-next-line no-await-in-loop
        await rejects(upsertMappingRow(dataAccess, { ...TARGET, siteId: bad }, log), (e) => {
          expect(e.status).to.equal(409);
          expect(e.message).to.match(/Site could not be resolved/);
          return true;
        });
      }
      expect(dataAccess.services.postgrestClient.from).not.to.have.been.called;
    });

    it('refuses incomplete slices and missing storage before writing', async () => {
      for (const partial of [
        { brandId: '' }, { semrushProjectId: null }, { languageCode: undefined },
        { geoTargetId: 0 }, { geoTargetId: undefined }, { geoTargetId: -1 },
      ]) {
        // eslint-disable-next-line no-await-in-loop
        await rejects(upsertMappingRow(dataAccess, { ...TARGET, ...partial }, log), /identity is incomplete/);
      }
      await rejects(upsertMappingRow({}, TARGET, log), /storage is unavailable/);
      await rejects(upsertMappingRow(null, TARGET, log), /storage is unavailable/);
      expect(query.upsert).not.to.have.been.called;
    });

    it('reports an unreadable existing row as a rejected write', async () => {
      query.maybeSingle.resolves({ data: null, error: { message: 'down' } });
      await rejects(upsertMappingRow(dataAccess, TARGET, log), (e) => {
        expect(e.status).to.equal(503);
        expect(e.writeRejected).to.equal(true);
        return true;
      });
      expect(query.upsert).not.to.have.been.called;
    });

    it('does not acknowledge an unreadable or missing mapping as persisted', async () => {
      query.single.resolves({ error: { message: 'column unavailable' }, data: null });
      await rejects(upsertMappingRow(dataAccess, TARGET, log), (e) => {
        expect(e.writeRejected).to.equal(false);
        return true;
      });
      query.single.resolves({ error: null, data: null });
      await rejects(upsertMappingRow(dataAccess, TARGET, log), /could not be persisted/);
      expect(log.error.firstCall.args[0]).to.include('SERENITY_MAPPING_ROW_WRITE_FAILED');
    });

    it('classifies SQL errors as rejected and the live-slice race as a non-alarmed conflict', async () => {
      query.single.resolves({ data: null, error: slicePartialUniqueError().cause });
      await rejects(upsertMappingRow(dataAccess, TARGET, log), (e) => {
        expect(e.status).to.equal(409);
        expect(e.writeRejected).to.equal(true);
        return true;
      });
      expect(log.warn.lastCall.args[0]).to.include('SERENITY_MAPPING_DUPLICATE_SLICE_SKIPPED');
      expect(log.error).not.to.have.been.called;
      query.single.resolves({ data: null, error: { code: '23505', message: 'uq_brand_to_semrush_project' } });
      await rejects(upsertMappingRow(dataAccess, TARGET, log), (e) => {
        expect(e.status).to.equal(503);
        expect(e.writeRejected).to.equal(true);
        return true;
      });
      query.single.resolves({ data: null, error: { code: '23505' } });
      await rejects(upsertMappingRow(dataAccess, TARGET, log), /could not be persisted/);
      query.single.rejects(new Error('socket'));
      await rejects(upsertMappingRow(dataAccess, TARGET, log), (e) => {
        expect(e.writeRejected).to.equal(false);
        return true;
      });
    });
  });

  describe('upsertMappingRow without serenity_v2 (requireComplete: false)', () => {
    const workspaceId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const siteId = '22222222-3333-4444-8555-666666666666';
    const LENIENT = { requireComplete: false };
    let query;
    let dataAccess;

    beforeEach(() => {
      query = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: null, error: null }),
        upsert: sinon.stub().resolves({ error: null }),
      };
      dataAccess = {
        BrandSemrushProject: { create: sinon.stub().resolves() },
        services: { postgrestClient: { from: sinon.stub().returns(query) } },
      };
    });

    it('writes workspace and Site when both resolved, without a warning', async () => {
      await upsertMappingRow(dataAccess, {
        ...SLICE, workspaceId: workspaceId.toUpperCase(), siteId, organizationId: 'org-1',
      }, log, LENIENT);
      expect(query.upsert).to.have.been.calledOnceWithExactly({
        brand_id: BRAND,
        semrush_project_id: 'proj-1',
        semrush_location_id: 2840,
        language: 'en',
        semrush_workspace_id: workspaceId,
        site_id: siteId,
        deleted_at: null,
      }, { onConflict: 'semrush_project_id', ignoreDuplicates: false });
      expect(log.warn).not.to.have.been.called;
    });

    it('writes what resolved and warns with the missing columns', async () => {
      for (const [slice, missing] of [
        [{ workspaceId, siteId: null }, ['site_id']],
        [{ workspaceId: 'nope', siteId }, ['semrush_workspace_id']],
        [{}, ['semrush_workspace_id', 'site_id']],
      ]) {
        log.warn.resetHistory();
        query.upsert.resetHistory();
        // eslint-disable-next-line no-await-in-loop
        await upsertMappingRow(dataAccess, { ...SLICE, ...slice, organizationId: 'org-1' }, log, LENIENT);
        expect(query.upsert).to.have.been.calledOnce;
        expect(log.warn).to.have.been.calledOnceWithExactly('serenity.mappingRow.missingColumns', {
          organizationId: 'org-1', brandId: BRAND, semrushProjectId: 'proj-1', missing,
        });
      }
    });

    it('alerts (error token + metric) for missing site, workspace, both; not when complete', async () => {
      const cases = [
        [{ workspaceId, siteId: null }, ['site_id'], 'site_id'],
        [{ workspaceId: 'nope', siteId }, ['semrush_workspace_id'], 'semrush_workspace_id'],
        [{}, ['semrush_workspace_id', 'site_id'], 'both'],
      ];
      for (const [slice, missing, dim] of cases) {
        log.error.resetHistory();
        const sink = sinon.stub(console, 'log');
        try {
          // eslint-disable-next-line no-await-in-loop
          await upsertMappingRow(dataAccess, { ...SLICE, ...slice, organizationId: 'org-1' }, log, { ...LENIENT, caller: 'test-caller' });
        } finally {
          sink.restore();
        }
        expect(log.error).to.have.been.calledOnceWithExactly(
          sinon.match(/^SERENITY_MAPPING_ROW_SITELESS /),
          {
            organizationId: 'org-1', brandId: BRAND, semrushProjectId: 'proj-1', missing, caller: 'test-caller',
          },
        );
        const line = JSON.parse(sink.firstCall.args[0]);
        // eslint-disable-next-line no-underscore-dangle
        expect(line._aws.CloudWatchMetrics[0].Namespace).to.equal('Mysticat/SerenityMappingRow');
        expect(line.MappingRowSiteless).to.equal(1);
        expect(line.Missing).to.equal(dim);
        expect(line.Caller).to.equal('test-caller');
      }
      // no caller -> 'unspecified'
      log.error.resetHistory();
      let sink = sinon.stub(console, 'log');
      await upsertMappingRow(dataAccess, { ...SLICE }, log, LENIENT);
      sink.restore();
      expect(JSON.parse(sink.firstCall.args[0]).Caller).to.equal('unspecified');
      expect(log.error.firstCall.args[1].caller).to.equal('unspecified');
      // complete row -> no alert
      log.error.resetHistory();
      sink = sinon.stub(console, 'log');
      await upsertMappingRow(dataAccess, { ...SLICE, workspaceId, siteId }, log, LENIENT);
      sink.restore();
      expect(log.error).not.to.have.been.called;
      expect(sink).not.to.have.been.called;
    });

    it('does not alert when the write is rejected', async () => {
      query.upsert.resolves({ error: { message: 'boom' } });
      log.error.resetHistory();
      await upsertMappingRow(dataAccess, { ...SLICE }, log, LENIENT);
      const tokens = log.error.getCalls().map((c) => c.args[0]);
      expect(tokens.some((x) => x.startsWith('SERENITY_MAPPING_ROW_SITELESS'))).to.equal(false);
    });

    it('keeps an existing Site link and workspace', async () => {
      const otherWs = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      query.maybeSingle.resolves({
        data: { brand_id: BRAND, site_id: 'kept-site', semrush_workspace_id: otherWs.toUpperCase() },
        error: null,
      });
      await upsertMappingRow(dataAccess, { ...SLICE, workspaceId, siteId }, log, LENIENT);
      const row = query.upsert.firstCall.args[0];
      expect(row).not.to.have.property('site_id');
      expect(row).not.to.have.property('semrush_workspace_id');
      expect(query.upsert.firstCall.args[1]).to.deep.equal({ onConflict: 'semrush_project_id', ignoreDuplicates: false });
      expect(log.warn).to.have.been.calledWith('serenity.mappingRow.ownershipConflict', sinon.match({ conflict: 'workspace' }));
      expect(log.warn).not.to.have.been.calledWith('serenity.mappingRow.missingColumns');
    });

    it('never moves a row held by another brand, and warns', async () => {
      query.maybeSingle.resolves({ data: { brand_id: 'other', site_id: null, semrush_workspace_id: null }, error: null });
      await upsertMappingRow(dataAccess, {
        ...SLICE, workspaceId, siteId, organizationId: 'org-1',
      }, log, LENIENT);
      expect(query.upsert).not.to.have.been.called;
      expect(log.warn).to.have.been.calledOnceWithExactly('serenity.mappingRow.ownershipConflict', {
        organizationId: 'org-1', brandId: BRAND, semrushProjectId: 'proj-1', conflict: 'brand',
      });
    });

    it('only inserts an absent row when the existing row cannot be read', async () => {
      query.maybeSingle.resolves({ data: null, error: { message: 'down' } });
      await upsertMappingRow(dataAccess, { ...SLICE, workspaceId, siteId }, log, LENIENT);
      expect(query.upsert).to.have.been.calledOnceWithExactly({
        brand_id: BRAND,
        semrush_project_id: 'proj-1',
        semrush_location_id: 2840,
        language: 'en',
        deleted_at: null,
        semrush_workspace_id: workspaceId,
        site_id: siteId,
      }, { onConflict: 'semrush_project_id', ignoreDuplicates: true });
      expect(log.warn).not.to.have.been.calledWith('serenity.mappingRow.missingColumns');
      expect(log.warn).to.have.been.calledWithMatch(/existing row unreadable/);
    });

    it('skips an incomplete slice and no data access without throwing', async () => {
      await upsertMappingRow(dataAccess, { ...SLICE, geoTargetId: 0 }, log, LENIENT);
      await upsertMappingRow(null, { ...SLICE }, log, LENIENT);
      await upsertMappingRow(dataAccess, { ...SLICE, geoTargetId: 0 }, undefined, LENIENT);
      expect(query.upsert).not.to.have.been.called;
      expect(log.error).to.have.been.calledWithMatch(/SERENITY_MAPPING_ROW_WRITE_FAILED.*incomplete slice/);
    });

    it('writes through PostgREST without the model', async () => {
      delete dataAccess.BrandSemrushProject;
      await upsertMappingRow(dataAccess, { ...SLICE, workspaceId, siteId }, log, LENIENT);
      expect(query.upsert).to.have.been.calledOnce;
    });

    it('writes nothing without a PostgREST client, since ownership cannot be read', async () => {
      delete dataAccess.services;
      await upsertMappingRow(dataAccess, { ...SLICE, workspaceId, siteId }, log, LENIENT);
      expect(dataAccess.BrandSemrushProject.create).not.to.have.been.called;
      expect(log.warn).to.have.been.calledWith('serenity.mappingRow.missingColumns', sinon.match({
        missing: ['semrush_workspace_id', 'site_id'], written: false,
      }));
    });

    it('retries a failed write once and recovers when the retry succeeds', async () => {
      query.upsert.onFirstCall().resolves({ error: { code: '08006', message: 'down' } });
      await upsertMappingRow(dataAccess, { ...SLICE, workspaceId, siteId }, log, LENIENT);
      expect(query.upsert).to.have.been.calledTwice;
      expect(log.error).not.to.have.been.calledWithMatch(/SERENITY_MAPPING_ROW_WRITE_FAILED/);
    });

    it('alarms after the single retry also fails', async () => {
      query.upsert.resolves({ error: { code: '08006', message: 'down' } });
      await upsertMappingRow(dataAccess, { ...SLICE, workspaceId, siteId }, log, LENIENT);
      expect(query.upsert).to.have.been.calledTwice;
      expect(log.error).to.have.been.calledOnce;
      expect(log.error).to.have.been.calledWithMatch(/SERENITY_MAPPING_ROW_WRITE_FAILED/);
    });

    it('does not retry a duplicate-slice conflict', async () => {
      query.upsert.resolves({ error: slicePartialUniqueError().cause });
      await upsertMappingRow(dataAccess, { ...SLICE, workspaceId, siteId }, log, LENIENT);
      expect(query.upsert).to.have.been.calledOnce;
    });

    it('swallows a duplicate-slice race and a write failure', async () => {
      query.upsert.resolves({ error: slicePartialUniqueError().cause });
      await upsertMappingRow(dataAccess, { ...SLICE, workspaceId, siteId }, log, LENIENT);
      expect(log.warn).to.have.been.calledWithMatch(/SERENITY_MAPPING_DUPLICATE_SLICE_SKIPPED/);
      query.upsert.resolves({ error: { code: '42501', message: 'denied' } });
      await upsertMappingRow(dataAccess, { ...SLICE, workspaceId, siteId }, log, LENIENT);
      expect(log.error).to.have.been.calledWithMatch(/SERENITY_MAPPING_ROW_WRITE_FAILED/);
      query.upsert.rejects(new Error('network'));
      await upsertMappingRow(dataAccess, { ...SLICE, workspaceId, siteId }, undefined, LENIENT);
    });
  });

  describe('requiresCompleteProjectRows', () => {
    async function load(flag) {
      return esmock('../../../src/support/serenity/mapping-rows.js', {
        '../../../src/support/serenity/serenity-active.js': { isSerenityV2ActiveForOrg: flag },
      });
    }

    it('is true only for an org with serenity_v2', async () => {
      const on = await load(sinon.stub().resolves(true));
      expect(await on.requiresCompleteProjectRows({}, 'org-1', log)).to.equal(true);
      const off = await load(sinon.stub().resolves(false));
      expect(await off.requiresCompleteProjectRows({}, 'org-1', log)).to.equal(false);
    });

    it('treats an unreadable flag as off and warns', async () => {
      const mod = await load(sinon.stub().rejects(new Error('flag down')));
      expect(await mod.requiresCompleteProjectRows({}, 'org-1', log)).to.equal(false);
      expect(log.warn).to.have.been.calledWith('serenity.mappingRow.flagUnreadable', {
        organizationId: 'org-1', error: 'flag down',
      });
      expect(await mod.requiresCompleteProjectRows({}, 'org-1')).to.equal(false);
    });

    it('is false without an org', async () => {
      const flag = sinon.stub().resolves(true);
      const mod = await load(flag);
      expect(await mod.requiresCompleteProjectRows({}, null, log)).to.equal(false);
      expect(await mod.requiresCompleteProjectRows({}, '', log)).to.equal(false);
      expect(flag).not.to.have.been.called;
    });
  });

  describe('tombstoneMappingRow', () => {
    it('no-ops when dataAccess has no BrandSemrushProject or semrushProjectId is missing', async () => {
      await tombstoneMappingRow({}, 'proj-1', log);
      await tombstoneMappingRow({ BrandSemrushProject: {} }, '', log);
      expect(log.error).to.not.have.been.called;
    });

    it('is a no-op when no row matches', async () => {
      const findBySemrushProjectId = sinon.stub().resolves(null);
      await tombstoneMappingRow({ BrandSemrushProject: { findBySemrushProjectId } }, 'proj-1', log);
      expect(log.error).to.not.have.been.called;
    });

    it('sets deletedAt and saves the matched row', async () => {
      const row = fakeRow();
      const findBySemrushProjectId = sinon.stub().resolves(row);
      await tombstoneMappingRow({ BrandSemrushProject: { findBySemrushProjectId } }, 'proj-1', log);

      expect(row.setDeletedAt).to.have.been.calledOnce;
      expect(row.setDeletedAt.firstCall.args[0]).to.be.a('string');
      expect(row.save).to.have.been.calledOnce;
    });

    it('returns the tombstoned row siteId (LLMO-6405 R12); null when unmatched', async () => {
      const row = fakeRow({ siteId: 'site-42' });
      const found = { BrandSemrushProject: { findBySemrushProjectId: sinon.stub().resolves(row) } };
      expect(await tombstoneMappingRow(found, 'proj-1', log)).to.deep.equal({ siteId: 'site-42', tombstoned: true });

      const notFound = sinon.stub().resolves(null);
      const missing = { BrandSemrushProject: { findBySemrushProjectId: notFound } };
      expect(await tombstoneMappingRow(missing, 'proj-1', log))
        .to.deep.equal({ siteId: null, tombstoned: false });

      expect(await tombstoneMappingRow({}, 'proj-1', log))
        .to.deep.equal({ siteId: null, tombstoned: false });

      const gone = fakeRow({ siteId: 'site-42', deletedAt: '2026-01-01T00:00:00.000Z' });
      const findGone = sinon.stub().resolves(gone);
      const again = { BrandSemrushProject: { findBySemrushProjectId: findGone } };
      expect(await tombstoneMappingRow(again, 'proj-1', log))
        .to.deep.equal({ siteId: 'site-42', tombstoned: false });
    });

    it('logs the alarmed token and swallows a save failure', async () => {
      const row = fakeRow();
      row.save.rejects(new Error('boom'));
      const findBySemrushProjectId = sinon.stub().resolves(row);
      await tombstoneMappingRow({ BrandSemrushProject: { findBySemrushProjectId } }, 'proj-1', log);

      expect(log.error).to.have.been.calledOnce;
      expect(log.error.firstCall.args[0]).to.include('SERENITY_MAPPING_ROW_WRITE_FAILED');
    });
  });

  describe('tombstoneAllForBrand', () => {
    it('no-ops when dataAccess has no BrandSemrushProject or brandId is missing', async () => {
      await tombstoneAllForBrand({}, BRAND, log);
      await tombstoneAllForBrand({ BrandSemrushProject: {} }, '', log);
      expect(log.error).to.not.have.been.called;
    });

    it('tombstones only live rows, leaving already-tombstoned rows untouched', async () => {
      const live1 = fakeRow();
      const live2 = fakeRow();
      const alreadyTombstoned = fakeRow({ deletedAt: '2026-06-01T00:00:00.000Z' });
      const allByBrandId = sinon.stub().resolves([live1, alreadyTombstoned, live2]);
      await tombstoneAllForBrand({ BrandSemrushProject: { allByBrandId } }, BRAND, log);

      expect(live1.setDeletedAt).to.have.been.calledOnce;
      expect(live1.save).to.have.been.calledOnce;
      expect(live2.setDeletedAt).to.have.been.calledOnce;
      expect(live2.save).to.have.been.calledOnce;
      expect(alreadyTombstoned.setDeletedAt).to.not.have.been.called;
      expect(alreadyTombstoned.save).to.not.have.been.called;
    });

    it('is a no-op (no throw) when the brand has no rows', async () => {
      const allByBrandId = sinon.stub().resolves([]);
      await tombstoneAllForBrand({ BrandSemrushProject: { allByBrandId } }, BRAND, log);
      expect(log.error).to.not.have.been.called;
    });

    it('logs the alarmed token and swallows a bulk-tombstone failure', async () => {
      const allByBrandId = sinon.stub().rejects(new Error('boom'));
      await tombstoneAllForBrand({ BrandSemrushProject: { allByBrandId } }, BRAND, log);

      expect(log.error).to.have.been.calledOnce;
      expect(log.error.firstCall.args[0]).to.include('SERENITY_MAPPING_ROW_WRITE_FAILED');
    });

    it('tolerates a non-array result from allByBrandId (defensive fallback)', async () => {
      const allByBrandId = sinon.stub().resolves(null);
      await tombstoneAllForBrand({ BrandSemrushProject: { allByBrandId } }, BRAND, log);
      expect(log.error).to.not.have.been.called;
    });

    it('processes every row even when one save rejects, and logs only the partial-failure count', async () => {
      const live1 = fakeRow();
      const live2 = fakeRow();
      const live3 = fakeRow();
      live2.save.rejects(new Error('boom'));
      const allByBrandId = sinon.stub().resolves([live1, live2, live3]);
      await tombstoneAllForBrand({ BrandSemrushProject: { allByBrandId } }, BRAND, log);

      // Every row was attempted — a single rejection did not abandon the rest.
      expect(live1.save).to.have.been.calledOnce;
      expect(live2.save).to.have.been.calledOnce;
      expect(live3.save).to.have.been.calledOnce;
      expect(log.error).to.have.been.calledOnce;
      expect(log.error.firstCall.args[0]).to.include('SERENITY_MAPPING_ROW_WRITE_FAILED');
      expect(log.error.firstCall.args[1]).to.include({ failed: 1, total: 3 });
    });
  });

  describe('linkSiteToLiveRows', () => {
    const SITE = 'site-1';

    it('no-ops when dataAccess has no BrandSemrushProject, brandId, or siteId is missing', async () => {
      await linkSiteToLiveRows({}, BRAND, SITE, log);
      await linkSiteToLiveRows({ BrandSemrushProject: {} }, '', SITE, log);
      await linkSiteToLiveRows({ BrandSemrushProject: {} }, BRAND, null, log);
      expect(log.error).to.not.have.been.called;
    });

    it('links only live rows with no existing siteId; never overwrites an existing link', async () => {
      const unlinked = fakeRow();
      const alreadyLinked = fakeRow({ siteId: 'site-other' });
      const tombstonedUnlinked = fakeRow({ deletedAt: '2026-06-01T00:00:00.000Z' });
      const allByBrandId = sinon.stub().resolves([unlinked, alreadyLinked, tombstonedUnlinked]);
      await linkSiteToLiveRows({ BrandSemrushProject: { allByBrandId } }, BRAND, SITE, log);

      expect(unlinked.setSiteId).to.have.been.calledOnceWith(SITE);
      expect(unlinked.save).to.have.been.calledOnce;
      expect(alreadyLinked.setSiteId).to.not.have.been.called;
      expect(tombstonedUnlinked.setSiteId).to.not.have.been.called;
    });

    it('logs the alarmed token and swallows a link failure', async () => {
      const allByBrandId = sinon.stub().rejects(new Error('boom'));
      await linkSiteToLiveRows({ BrandSemrushProject: { allByBrandId } }, BRAND, SITE, log);

      expect(log.error).to.have.been.calledOnce;
      expect(log.error.firstCall.args[0]).to.include('SERENITY_MAPPING_ROW_WRITE_FAILED');
    });

    it('tolerates a non-array result from allByBrandId (defensive fallback)', async () => {
      const allByBrandId = sinon.stub().resolves(undefined);
      await linkSiteToLiveRows({ BrandSemrushProject: { allByBrandId } }, BRAND, SITE, log);
      expect(log.error).to.not.have.been.called;
    });

    it('links every eligible row even when one save rejects, and logs only the partial-failure count', async () => {
      const unlinked1 = fakeRow();
      const unlinked2 = fakeRow();
      unlinked2.save.rejects(new Error('boom'));
      const allByBrandId = sinon.stub().resolves([unlinked1, unlinked2]);
      await linkSiteToLiveRows({ BrandSemrushProject: { allByBrandId } }, BRAND, SITE, log);

      expect(unlinked1.setSiteId).to.have.been.calledOnceWith(SITE);
      expect(unlinked2.setSiteId).to.have.been.calledOnceWith(SITE);
      expect(log.error).to.have.been.calledOnce;
      expect(log.error.firstCall.args[0]).to.include('SERENITY_MAPPING_ROW_WRITE_FAILED');
      expect(log.error.firstCall.args[1]).to.include({ failed: 1, total: 2 });
    });
  });

  describe('projectsForSite', () => {
    const SITE = 'site-1';

    it('returns [] when dataAccess has no BrandSemrushProject, brandId, or siteId is missing', async () => {
      expect(await projectsForSite({}, BRAND, SITE)).to.deep.equal([]);
      expect(await projectsForSite({ BrandSemrushProject: {} }, '', SITE)).to.deep.equal([]);
      expect(await projectsForSite({ BrandSemrushProject: {} }, BRAND, null)).to.deep.equal([]);
    });

    it('returns only live rows whose siteId matches, excluding tombstoned and other-site rows', async () => {
      const matching = fakeRow({ siteId: SITE });
      const otherSite = fakeRow({ siteId: 'site-other' });
      const tombstonedMatching = fakeRow({ siteId: SITE, deletedAt: '2026-06-01T00:00:00.000Z' });
      const allByBrandId = sinon.stub().resolves([matching, otherSite, tombstonedMatching]);

      const rows = await projectsForSite({ BrandSemrushProject: { allByBrandId } }, BRAND, SITE);

      expect(rows).to.deep.equal([matching]);
    });

    it('returns every live row sharing the site (locale variants of one market)', async () => {
      const first = fakeRow({ siteId: SITE });
      const second = fakeRow({ siteId: SITE });
      const allByBrandId = sinon.stub().resolves([first, second]);

      const rows = await projectsForSite({ BrandSemrushProject: { allByBrandId } }, BRAND, SITE);

      expect(rows).to.deep.equal([first, second]);
    });

    it('tolerates a non-array result from allByBrandId (defensive fallback)', async () => {
      const allByBrandId = sinon.stub().resolves(null);
      expect(await projectsForSite({ BrandSemrushProject: { allByBrandId } }, BRAND, SITE))
        .to.deep.equal([]);
    });
  });

  describe('linkSiteToRow', () => {
    const PROJECT = 'proj-new';
    const SITE = 'site-1';

    it('no-ops when dataAccess has no BrandSemrushProject, projectId, or siteId is missing', async () => {
      const findBySemrushProjectId = sinon.stub().resolves(fakeRow());
      await linkSiteToRow({}, PROJECT, SITE, log);
      await linkSiteToRow({ BrandSemrushProject: { findBySemrushProjectId } }, '', SITE, log);
      await linkSiteToRow({ BrandSemrushProject: { findBySemrushProjectId } }, PROJECT, '', log);

      expect(findBySemrushProjectId).to.not.have.been.called;
      expect(log.error).to.not.have.been.called;
    });

    it('links the site onto the one row named by the project id', async () => {
      const row = fakeRow();
      const findBySemrushProjectId = sinon.stub().resolves(row);
      await linkSiteToRow({ BrandSemrushProject: { findBySemrushProjectId } }, PROJECT, SITE, log);

      expect(findBySemrushProjectId).to.have.been.calledOnceWith(PROJECT);
      expect(row.setSiteId).to.have.been.calledOnceWith(SITE);
      expect(row.save).to.have.been.calledOnce;
    });

    it('never overwrites an existing link', async () => {
      // A row that already names a site has been spoken for — correcting a wrong
      // link is a deliberate act, not a side effect of creating a market.
      const row = fakeRow({ siteId: 'site-already-there' });
      const findBySemrushProjectId = sinon.stub().resolves(row);
      await linkSiteToRow({ BrandSemrushProject: { findBySemrushProjectId } }, PROJECT, SITE, log);

      expect(row.setSiteId).to.not.have.been.called;
      expect(row.save).to.not.have.been.called;
    });

    it('leaves a tombstoned row alone', async () => {
      const row = fakeRow({ deletedAt: '2026-08-19T00:00:00.000Z' });
      const findBySemrushProjectId = sinon.stub().resolves(row);
      await linkSiteToRow({ BrandSemrushProject: { findBySemrushProjectId } }, PROJECT, SITE, log);

      expect(row.setSiteId).to.not.have.been.called;
      expect(row.save).to.not.have.been.called;
    });

    it('is a no-op (no throw) when no row matches the project id', async () => {
      const findBySemrushProjectId = sinon.stub().resolves(null);
      await linkSiteToRow({ BrandSemrushProject: { findBySemrushProjectId } }, PROJECT, SITE, log);
      expect(log.error).to.not.have.been.called;
    });

    it('logs the alarmed token and swallows a save failure', async () => {
      const row = fakeRow();
      row.save.rejects(new Error('boom'));
      const findBySemrushProjectId = sinon.stub().resolves(row);
      await linkSiteToRow({ BrandSemrushProject: { findBySemrushProjectId } }, PROJECT, SITE, log);

      expect(log.error).to.have.been.calledOnce;
      expect(log.error.firstCall.args[0]).to.include('SERENITY_MAPPING_ROW_WRITE_FAILED');
      expect(log.error.firstCall.args[1]).to.include({ op: 'link-site-row' });
    });

    it('does not touch a sibling market of the same brand', async () => {
      // The race the by-brand sweep cannot close: two concurrent creates on one
      // brand each leave an unlinked row behind before either links, so a
      // siteId-IS-NULL scan would give the second caller's market the first
      // caller's site.
      const mine = fakeRow();
      const sibling = fakeRow();
      const findBySemrushProjectId = sinon.stub().resolves(mine);
      const allByBrandId = sinon.stub().resolves([mine, sibling]);
      await linkSiteToRow(
        { BrandSemrushProject: { findBySemrushProjectId, allByBrandId } },
        PROJECT,
        SITE,
        log,
      );

      expect(mine.setSiteId).to.have.been.calledOnceWith(SITE);
      expect(sibling.setSiteId).to.not.have.been.called;
      expect(allByBrandId).to.not.have.been.called;
    });
  });

  describe('relinkSiteForRows', () => {
    const NEW_SITE = 'site-new';

    it('no-ops when dataAccess/siteId/rows are missing or empty', async () => {
      const row = fakeRow({ siteId: 'site-old' });
      await relinkSiteForRows({}, [row], NEW_SITE, log);
      await relinkSiteForRows({ BrandSemrushProject: {} }, [row], '', log);
      await relinkSiteForRows({ BrandSemrushProject: {} }, [], NEW_SITE, log);
      await relinkSiteForRows({ BrandSemrushProject: {} }, null, NEW_SITE, log);

      expect(row.setSiteId).to.not.have.been.called;
      expect(row.save).to.not.have.been.called;
      expect(log.error).to.not.have.been.called;
    });

    it('DELIBERATELY overwrites an existing link on every supplied row', async () => {
      // Unlike linkSiteToRow, a re-point moves rows that already name a site.
      const a = fakeRow({ siteId: 'site-old' });
      const b = fakeRow({ siteId: 'site-old' });
      await relinkSiteForRows({ BrandSemrushProject: {} }, [a, b], NEW_SITE, log);

      expect(a.setSiteId).to.have.been.calledOnceWith(NEW_SITE);
      expect(b.setSiteId).to.have.been.calledOnceWith(NEW_SITE);
      expect(a.save).to.have.been.calledOnce;
      expect(b.save).to.have.been.calledOnce;
      expect(log.error).to.not.have.been.called;
    });

    it('logs the alarmed token on a partial save failure without throwing', async () => {
      const ok = fakeRow({ siteId: 'site-old' });
      const bad = fakeRow({ siteId: 'site-old' });
      bad.save.rejects(new Error('boom'));
      await relinkSiteForRows({ BrandSemrushProject: {} }, [ok, bad], NEW_SITE, log);

      expect(ok.save).to.have.been.calledOnce;
      expect(log.error).to.have.been.calledOnce;
      expect(log.error.firstCall.args[0]).to.include('SERENITY_MAPPING_ROW_WRITE_FAILED');
      expect(log.error.firstCall.args[1]).to.include({ op: 're-link-site' });
    });
  });

  describe('liveSliceHeldByOtherProject (sub-national duplicate check, LLMO-10151)', () => {
    const liveRows = (answer) => {
      const query = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        is: sinon.stub().returnsThis(),
        limit: sinon.stub().resolves(answer),
      };
      const from = sinon.stub().returns(query);
      return { query, dataAccess: { services: { postgrestClient: { from } } } };
    };
    const SLICE_QUERY = { brandId: BRAND, geoTargetId: 21145, languageCode: 'en' };

    it('reads the live rows of the brand, location and language', async () => {
      const { query, dataAccess } = liveRows({ data: [], error: null });
      expect(await liveSliceHeldByOtherProject(dataAccess, SLICE_QUERY)).to.equal(false);
      expect(dataAccess.services.postgrestClient.from).to.have.been.calledOnceWith('brand_to_semrush_projects');
      expect(query.eq.args).to.deep.equal([
        ['brand_id', BRAND], ['semrush_location_id', 21145], ['language', 'en'],
      ]);
      expect(query.is).to.have.been.calledOnceWith('deleted_at', null);
      expect(query.limit).to.have.been.calledOnceWith(2);
    });

    it('counts another project, but not the excepted one in any letter case', async () => {
      const own = liveRows({ data: [{ semrush_project_id: 'PROJ-1' }], error: null });
      expect(await liveSliceHeldByOtherProject(own.dataAccess, { ...SLICE_QUERY, exceptProjectId: 'proj-1' }))
        .to.equal(false);
      const other = liveRows({ data: [{ semrush_project_id: 'proj-2' }], error: null });
      expect(await liveSliceHeldByOtherProject(other.dataAccess, { ...SLICE_QUERY, exceptProjectId: 'proj-1' }))
        .to.equal(true);
      expect(await liveSliceHeldByOtherProject(other.dataAccess, SLICE_QUERY)).to.equal(true);
    });

    it('answers 503 with the cause for a read error or an answer that is not a list', async () => {
      const cause = { code: '42501', message: 'permission denied' };
      for (const answer of [{ data: null, error: cause }, { data: { id: 1 }, error: null }]) {
        // eslint-disable-next-line no-await-in-loop
        const error = await liveSliceHeldByOtherProject(liveRows(answer).dataAccess, SLICE_QUERY)
          .catch((e) => e);
        expect(error.status).to.equal(503);
        expect(error.cause).to.equal(answer.error);
      }
    });
  });
});
