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
import { Request, Response } from '@adobe/fetch';
import { ProjectEngineApiError } from '@adobe-aem-sites/spacecat-shared-project-engine-client';
import {
  authorizeExactProjectRead,
  parseProjectReadRequest,
  projectConfigurationNoStore,
  readExactProjectConfiguration,
} from '../../../src/support/serenity/project-read.js';
import { SerenityTransportError } from '../../../src/support/serenity/serenity-transport-error.js';

const TARGET = {
  organizationId: '11111111-1111-4111-b111-111111111111',
  brandId: 'ab111111-1111-4111-b111-111111111111',
  workspaceId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
  semrushProjectId: 'b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e',
};
const PATH = `/v2/orgs/${TARGET.organizationId}/brands/${TARGET.brandId}/serenity/projects/${TARGET.semrushProjectId}/configuration`;

function nativeProject() {
  return {
    id: TARGET.semrushProjectId,
    name: 'Synthetic local project',
    is_paused: false,
    domain: 'example.com',
    publish_status: 'native-state-verbatim',
    updated_at: '2026-10-29T12:00:00Z',
    published_at: '2026-10-28T12:00:00Z',
    primary_url: 'https://do-not-use.example/flat',
    draft_id: 'not-a-revision',
    role: 'not-a-grant',
    settings: {
      ai: {
        brand_name_display: 'Example',
        brand_names: ['Example', 'EXAMPLE'],
        primary_url: 'https://example.com/nested',
        location: { id: 2840, name: 'United States' },
        language: { id: 'english', name: 'English', code: 'en-GB' },
      },
      ci: { competitors: ['not-an-aio-benchmark'] },
    },
  };
}

describe('exact project configuration reader', () => {
  let sandbox;
  let payload;
  let transport;
  let dataAccess;
  let reloadWorkspace;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    payload = nativeProject();
    transport = { getProject: sandbox.stub().callsFake(async () => payload) };
    reloadWorkspace = sandbox.stub().resolves(TARGET.workspaceId);
    dataAccess = {
      Brand: { findById: sandbox.stub() },
      BrandSemrushProject: {
        allByBrandId: sandbox.stub().resolves([{
          getBrandId: () => TARGET.brandId,
          getSemrushProjectId: () => TARGET.semrushProjectId,
          getDeletedAt: () => null,
        }]),
      },
    };
  });

  afterEach(() => sandbox.restore());

  function parse(query, params = {}) {
    const projectId = params.serenityProjectId ?? TARGET.semrushProjectId;
    const path = PATH.replace(TARGET.semrushProjectId, encodeURIComponent(projectId));
    return parseProjectReadRequest({
      params: {
        spaceCatId: TARGET.organizationId,
        brandId: TARGET.brandId,
        serenityProjectId: TARGET.semrushProjectId,
        ...params,
      },
      request: { url: `https://api.example.invalid${path}?${query}` },
    });
  }

  it('accepts explicit views and opaque IDs without decoding a second time', () => {
    const workspaceId = 'workspace:child %1';
    const projectId = 'project %2Fname';
    const result = parse(new URLSearchParams({
      view: 'published', expectedWorkspaceId: workspaceId,
    }), { serenityProjectId: projectId });
    expect(result).to.deep.equal({
      target: { ...TARGET, workspaceId, semrushProjectId: projectId },
      view: 'published',
    });
  });

  it('accepts the router encoded path without changing a literal percent ID', () => {
    const projectId = 'project %2Fname';
    const encodedId = encodeURIComponent(projectId);
    const result = parseProjectReadRequest({
      params: {
        spaceCatId: TARGET.organizationId,
        brandId: TARGET.brandId,
        serenityProjectId: encodedId,
      },
      request: {
        url: `https://api.example.invalid${PATH.replace(TARGET.semrushProjectId, encodedId)}?view=draft&expectedWorkspaceId=${TARGET.workspaceId}`,
      },
    });
    expect(result.target.semrushProjectId).to.equal(projectId);
  });

  [
    '',
    'view=draft',
    `expectedWorkspaceId=${TARGET.workspaceId}`,
    `view=latest&expectedWorkspaceId=${TARGET.workspaceId}`,
    `view=draft&view=published&expectedWorkspaceId=${TARGET.workspaceId}`,
    `view=draft&expectedWorkspaceId=${TARGET.workspaceId}&expectedWorkspaceId=other`,
    `view=draft&expectedWorkspaceId=${TARGET.workspaceId}&geoTargetId=2840`,
    'view=draft&expectedWorkspaceId=..',
    'view=draft&expectedWorkspaceId=foreign%2Fworkspace',
    'view=draft&expectedWorkspaceId=%00',
  ].forEach((query) => {
    it(`rejects invalid selectors before admission: ${query || '(omitted)'}`, () => {
      expect(() => parse(query)).to.throw().with.property('code', 'invalidRequest');
      expect(transport.getProject).not.to.have.been.called;
    });
  });

  ['/', '\\', '..', '\0', ''].forEach((id) => {
    it(`rejects an unsafe project path ID ${JSON.stringify(id)}`, () => {
      expect(() => parse(`view=draft&expectedWorkspaceId=${TARGET.workspaceId}`, { serenityProjectId: id })).to.throw().with.property('status', 400);
    });
  });

  it('admits only a live exact owned mapping, independent of array order or locale', async () => {
    dataAccess.BrandSemrushProject.allByBrandId.resolves([
      {
        getBrandId: () => TARGET.brandId,
        getSemrushProjectId: () => 'older-same-locale-project',
        getDeletedAt: () => null,
      },
      ...(await dataAccess.BrandSemrushProject.allByBrandId()),
    ]);
    const result = await authorizeExactProjectRead(dataAccess, TARGET, { reloadWorkspace, parentWorkspaceId: 'different-parent' });
    expect(result).to.deep.equal(TARGET);
    expect(dataAccess.BrandSemrushProject.allByBrandId).to.have.been.calledWith(TARGET.brandId);
    expect(transport.getProject).not.to.have.been.called;
  });

  it('rejects a changed or parent workspace before querying mappings', async () => {
    for (const workspaceId of ['moved-workspace', null, 'parent-workspace']) {
      reloadWorkspace.resolves(workspaceId);
      // eslint-disable-next-line no-await-in-loop
      await expect(authorizeExactProjectRead(dataAccess, TARGET, { reloadWorkspace, parentWorkspaceId: 'parent-workspace' })).to.be.rejected.and.eventually.have.property('code', 'projectBindingChanged');
    }
    expect(dataAccess.BrandSemrushProject.allByBrandId).not.to.have.been.called;
  });

  it('rejects an exact parent binding before querying otherwise live owned mappings', async () => {
    const parentWorkspaceId = 'c3d4e5f6-a7b8-4c9d-8e0f-1a2b3c4d5e6f';
    const target = { ...TARGET, workspaceId: parentWorkspaceId };
    reloadWorkspace.resolves(parentWorkspaceId);
    await expect(authorizeExactProjectRead(dataAccess, target, {
      reloadWorkspace, parentWorkspaceId,
    })).to.be.rejected.and.eventually.include({ code: 'projectBindingChanged', status: 409 });
    expect(dataAccess.BrandSemrushProject.allByBrandId).not.to.have.been.called;
    expect(transport.getProject).not.to.have.been.called;
  });

  it('refuses admission when the current local organization workspace is absent', async () => {
    await expect(authorizeExactProjectRead(dataAccess, TARGET, {
      reloadWorkspace, parentWorkspaceId: null,
    })).to.be.rejected.and.eventually.have.property('code', 'projectBindingChanged');
    expect(dataAccess.BrandSemrushProject.allByBrandId).not.to.have.been.called;
  });

  [
    { brandId: 'foreign-brand', deletedAt: null },
    { brandId: TARGET.brandId, deletedAt: '2026-10-29T12:00:00Z' },
  ].forEach(({ brandId, deletedAt }) => {
    it(`refuses foreign or tombstoned mappings: ${brandId}/${deletedAt}`, async () => {
      dataAccess.BrandSemrushProject.allByBrandId.resolves([{
        getBrandId: () => brandId,
        getSemrushProjectId: () => TARGET.semrushProjectId,
        getDeletedAt: () => deletedAt,
      }]);
      await expect(authorizeExactProjectRead(dataAccess, TARGET, {
        reloadWorkspace, parentWorkspaceId: 'different-parent',
      })).to.be.rejected.and.eventually.have.property('code', 'projectReadNotFound');
    });
  });

  ['draft', 'published'].forEach((view) => {
    it(`reads only the selected ${view} and whitelists settings without authority claims`, async () => {
      const result = await readExactProjectConfiguration(transport, TARGET, view);
      expect(transport.getProject).to.have.been.calledOnceWithExactly(TARGET.workspaceId, TARGET.semrushProjectId, { draft: view === 'draft' });
      expect(result.target).to.deep.equal(TARGET);
      expect(result.view).to.equal(view);
      expect(result.source).to.equal('semrush');
      expect(result.project.paused).to.equal(false);
      expect(result.project.publishStatus).to.equal('native-state-verbatim');
      expect(result.project.updatedAt).to.equal(payload.updated_at);
      expect(result.project.publishedAt).to.equal(payload.published_at);
      expect(result.settings).to.deep.equal({
        brandNameDisplay: 'Example',
        brandNames: ['Example', 'EXAMPLE'],
        primaryUrl: 'https://example.com/nested',
        location: { id: 2840, name: 'United States' },
        language: { id: 'english', name: 'English', code: 'en-GB' },
      });
      expect(result.evidence).to.deep.equal({ revision: null, modeAuthority: null });
      expect(result.unavailableFields).to.have.members(['evidence.revision', 'evidence.modeAuthority']);
      expect(result.project).not.to.have.any.keys('draft_id', 'role', 'settings');
      expect(result.settings).not.to.have.any.keys('competitors', 'canConfigure');
      result.settings.brandNames.push('local-only');
      expect(payload.settings.ai.brand_names).to.deep.equal(['Example', 'EXAMPLE']);
    });
  });

  it('preserves empty membership, parent/leaf availability and no flat/domain URL fallback', async () => {
    payload.settings.ai = { brand_names: [], location: { name: 'Somewhere' } };
    const result = await readExactProjectConfiguration(transport, TARGET, 'draft');
    expect(result.settings).to.deep.equal({
      brandNameDisplay: null,
      brandNames: [],
      primaryUrl: null,
      location: { id: null, name: 'Somewhere' },
      language: null,
    });
    expect(result.unavailableFields).to.have.members([
      'settings.brandNameDisplay', 'settings.primaryUrl',
      'settings.location.id', 'settings.language',
      'evidence.revision', 'evidence.modeAuthority',
    ]);
    expect(new Set(result.unavailableFields).size).to.equal(result.unavailableFields.length);
  });

  it('returns a genuinely empty AI object as explicitly partial, not fabricated settings', async () => {
    payload.settings.ai = {};
    const result = await readExactProjectConfiguration(transport, TARGET, 'draft');
    expect(result.settings).to.deep.equal({
      brandNameDisplay: null, brandNames: null, primaryUrl: null, location: null, language: null,
    });
    expect(result.unavailableFields).to.include.members([
      'settings.brandNames', 'settings.location', 'settings.language',
    ]);
    expect(result.unavailableFields).not.to.include('settings.language.code');
  });

  [
    ['wrong canonical project', () => { payload.id = 'other-project'; }, 502],
    ['missing paused', () => { delete payload.is_paused; }, 502],
    ['missing whole view', () => { delete payload.settings; }, 503],
    ['missing AI object', () => { payload.settings = {}; }, 503],
    ['null AI object', () => { payload.settings.ai = null; }, 502],
    ['null optional scalar', () => { payload.settings.ai.primary_url = null; }, 502],
    ['missing required language member', () => { delete payload.settings.ai.language.code; }, 502],
    ['wrong language scalar', () => { payload.settings.ai.language.id = 1; }, 502],
    ['null language object', () => { payload.settings.ai.language = null; }, 502],
    ['null location object', () => { payload.settings.ai.location = null; }, 502],
    ['null location member', () => { payload.settings.ai.location.name = null; }, 502],
    ['null location ID', () => { payload.settings.ai.location.id = null; }, 502],
    ['nonnumeric location ID', () => { payload.settings.ai.location.id = '2840'; }, 502],
    ['NaN location ID', () => { payload.settings.ai.location.id = NaN; }, 502],
    ['infinite location ID', () => { payload.settings.ai.location.id = Infinity; }, 502],
    ['malformed membership', () => { payload.settings.ai.brand_names = ['valid', 1]; }, 502],
  ].forEach(([name, mutate, status]) => {
    it(`rejects ${name} without a different-view fallback`, async () => {
      mutate();
      await expect(readExactProjectConfiguration(transport, TARGET, 'draft')).to.be.rejected.and.eventually.have.property('status', status);
      expect(transport.getProject).to.have.been.calledOnce;
    });
  });

  [
    ['raw', (detail) => new SyntaxError(detail)],
    ['SDK-wrapped', (detail) => new ProjectEngineApiError(undefined, 'GET', null, {
      cause: new SyntaxError(detail),
    })],
  ].forEach(([name, createError]) => {
    it(`maps ${name} native JSON decode failure to a generic 502 without retry`, async () => {
      const protectedDetail = 'synthetic protected native JSON detail';
      transport.getProject.rejects(createError(protectedDetail));
      const error = await expect(
        readExactProjectConfiguration(transport, TARGET, 'draft'),
      ).to.be.rejected;
      expect(error).to.include({
        code: 'invalidProjectResponse',
        status: 502,
        message: 'Invalid project configuration response',
      });
      const publicError = JSON.stringify({
        code: error.code,
        status: error.status,
        message: error.message,
        body: error.body,
        details: error.details,
      });
      expect(publicError).not.to.include(protectedDetail);
      expect(transport.getProject).to.have.been.calledOnceWithExactly(
        TARGET.workspaceId,
        TARGET.semrushProjectId,
        { draft: true },
      );
    });
  });

  [[403, 403, 'projectReadDenied', 'Project read denied'],
    [429, 429, 'projectReadRateLimited', 'Project read rate limited'],
    [404, 503, 'projectReadUnavailable', 'Project configuration read unavailable'],
    [500, 503, 'projectReadUnavailable', 'Project configuration read unavailable']]
    .forEach(([nativeStatus, status, code, message]) => {
      it(`maps native ${nativeStatus} truthfully without leaking its body`, async () => {
        const protectedMessage = 'internal URL and protected snapshot';
        const protectedBody = { secret: 'must-not-leak' };
        transport.getProject.rejects(
          new SerenityTransportError(nativeStatus, protectedMessage, protectedBody),
        );
        const error = await expect(readExactProjectConfiguration(transport, TARGET, 'published')).to.be.rejected;
        expect(error).to.include({ code, status, message });
        const publicError = JSON.stringify({
          code: error.code,
          status: error.status,
          message: error.message,
          body: error.body,
          details: error.details,
        });
        expect(publicError).not.to.include(protectedMessage);
        expect(publicError).not.to.include(protectedBody.secret);
      });
    });

  it('preserves wrapped native 401 with a generic public message', async () => {
    transport.getProject.rejects(new ProjectEngineApiError(undefined, 'GET', null, { cause: new SerenityTransportError(401, 'Private gateway authentication detail') }));
    await expect(readExactProjectConfiguration(transport, TARGET, 'draft'))
      .to.be.rejectedWith('Upstream authorization failed')
      .and.eventually.have.property('status', 401);
  });

  [200, 400, 401, 403, 409, 500, 503].forEach((status) => {
    it(`sets no-store even when an outer authentication/status handler returns ${status}`, async () => {
      const response = new Response('{}', { status });
      const inner = sandbox.stub().resolves(response);
      const wrapped = projectConfigurationNoStore(inner);
      const result = await wrapped(new Request(`https://api.example.invalid${PATH}`), {});
      expect(result).to.equal(response);
      expect(result.headers.get('cache-control')).to.equal('no-store');
    });
  });

  it('recognizes the runtime-prefixed route and leaves legacy/non-GET caching alone', async () => {
    const responses = [];
    const wrapped = projectConfigurationNoStore(async () => {
      const response = new Response('{}', { headers: { 'cache-control': 'private, max-age=10' } });
      responses.push(response);
      return response;
    });
    await wrapped(new Request(`https://runtime.example.invalid/api/v1/web/workspace/service${PATH}`), {});
    await wrapped(new Request(`https://api.example.invalid${PATH}`, { method: 'POST' }), {});
    await wrapped(new Request('https://api.example.invalid/v2/orgs/org/brands/brand/serenity/markets'), {});
    expect(responses.map((response) => response.headers.get('cache-control')))
      .to.deep.equal(['no-store', 'private, max-age=10', 'private, max-age=10']);
  });

  it('does not store projection successes or early errors, leaving default markets caching alone', async () => {
    const markets = `/v2/orgs/${TARGET.organizationId}/brands/${TARGET.brandId}/markets`;
    const cases = [
      { suffix: '?projection=projects', status: 200, expected: 'no-store' },
      { suffix: '?projection=projects', status: 403, expected: 'no-store' },
      { suffix: '?projection=invalid', status: 400, expected: 'no-store' },
      { suffix: '?projection=projects', status: 503, expected: 'no-store' },
      { suffix: '', status: 200, expected: 'private, max-age=10' },
    ];
    await Promise.all(cases.map(async ({ suffix, status, expected }) => {
      const wrapped = projectConfigurationNoStore(async () => new Response('{}', {
        status, headers: { 'cache-control': 'private, max-age=10' },
      }));
      const response = await wrapped(new Request(`https://api.example.invalid${markets}${suffix}`), {});
      expect(response.status).to.equal(status);
      expect(response.headers.get('cache-control')).to.equal(expected);
    }));
  });
});
