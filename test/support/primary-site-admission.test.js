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
import nock from 'nock';
import sinon from 'sinon';
import { createDataAccess } from '@adobe-aem-sites/spacecat-shared-data-access';
import {
  admitPrimarySiteBinding,
  isPrimarySiteAdmissionError,
  writePrimarySiteBinding,
} from '../../src/support/primary-site-admission.js';

describe('transactional primary-site admission transport', () => {
  const base = 'http://primary-admission.test';
  const organizationId = '11111111-1111-4111-8111-111111111111';
  const brandId = '22222222-2222-4222-8222-222222222222';
  const siteId = '33333333-3333-4333-8333-333333333333';
  const version = '2026-10-20T12:00:00.000001Z';
  const qualificationRevision = 'cohort-revision-1';
  let postgrestClient;
  let log;

  beforeEach(() => {
    ({ services: { postgrestClient } } = createDataAccess({
      postgrestUrl: base,
      postgrestApiKey: 'local-admission-test',
    }, console));
    log = { warn: sinon.stub(), error: sinon.stub() };
  });

  afterEach(() => {
    const pending = nock.pendingMocks().filter((mock) => mock.includes(base));
    nock.cleanAll();
    expect(pending).to.deep.equal([]);
  });

  function params(overrides = {}) {
    return {
      organizationId,
      brandId,
      siteId,
      status: 'active',
      expectedUpdatedAt: version,
      environment: 'dev',
      qualificationRevision,
      metadata: { name: 'Candidate', semrush_sub_workspace_id: 'candidate-workspace' },
      updatedBy: 'test-operator',
      postgrestClient,
      log,
      ...overrides,
    };
  }

  it('uses POST admission with server-selected identity and exact qualification/version', async () => {
    // Parallel Mocha workers can retain another file's unused interceptors.
    nock('http://unrelated-fixture.test').get('/unused').reply(200, {});
    nock(base).post('/rpc/wrpc_admit_brand_primary_binding', {
      p_organization_id: organizationId,
      p_brand_id: brandId,
      p_site_id: siteId,
      p_status: 'active',
      p_expected_updated_at: version,
      p_environment: 'dev',
      p_qualification_revision: qualificationRevision,
      p_provisioning: true,
      p_metadata: { name: 'Candidate', semrush_sub_workspace_id: 'candidate-workspace' },
    }).reply(200, {
      admitted: true,
      expected_updated_at: version,
      qualification_revision: qualificationRevision,
    });
    expect(await admitPrimarySiteBinding(params({ provisioning: true }))).to.deep.equal({
      admitted: true,
      expected_updated_at: version,
      qualification_revision: qualificationRevision,
    });
  });

  it('writes metadata, lifecycle and binding through one POST and returns its writer snapshot', async () => {
    const row = {
      id: brandId,
      organization_id: organizationId,
      site_id: siteId,
      status: 'active',
      updated_at: '2026-10-20T12:00:01.000001Z',
    };
    nock(base).post('/rpc/wrpc_write_brand_primary_binding', {
      p_organization_id: organizationId,
      p_brand_id: brandId,
      p_site_id: siteId,
      p_status: 'active',
      p_expected_updated_at: version,
      p_updated_by: 'test-operator',
      p_operation: 'update',
      p_metadata: { name: 'Candidate', semrush_sub_workspace_id: 'candidate-workspace' },
      p_qualification_revision: qualificationRevision,
      p_environment: 'dev',
    }).query({ select: 'id,organization_id,site_id,status,updated_at' }).reply(200, row);
    expect(await writePrimarySiteBinding(params({
      operation: 'update',
      select: 'id,organization_id,site_id,status,updated_at',
    }))).to.deep.equal({ data: row, error: null });
  });

  [
    ['brand_binding_changed', 'brand_stale_write', 409],
    ['brand_stale_write', 'brand_stale_write', 409],
    ['brand_name_conflict', 'brand_name_conflict', 409],
    ['brand_not_found', 'brand_not_found', 404],
    ['brand_site_org_mismatch', 'brand_site_org_mismatch', 409],
    ['primary_site_organization_mismatch', 'brand_site_org_mismatch', 409],
    ['primary_site_not_found', 'brand_site_org_mismatch', 409],
    ['shared_sites_not_enabled', 'shared_sites_not_enabled', 409],
    ['shared_site_not_eligible', 'shared_site_not_eligible', 409],
    ['shared_site_qualification_unavailable', 'shared_site_qualification_unavailable', 503],
  ].forEach(([databaseMessage, code, status]) => {
    [admitPrimarySiteBinding, writePrimarySiteBinding].forEach((operation) => {
      it(`${operation.name} maps ${databaseMessage} without provider details`, async () => {
        const rpc = operation === admitPrimarySiteBinding
          ? 'wrpc_admit_brand_primary_binding' : 'wrpc_write_brand_primary_binding';
        nock(base).post(`/rpc/${rpc}`).query(true).reply(status, {
          code: `PT${status}`,
          message: databaseMessage,
          details: 'private-admission-provider-detail',
        });

        const error = await operation(params()).catch((failure) => failure);
        expect(error).to.include({ status, code, retryable: status === 503 });
        expect(error.message).not.to.include('private-admission-provider-detail');
        expect(log.warn).to.have.been.calledOnce;
        expect(log.warn).to.have.been.calledWith(
          code === 'shared_site_qualification_unavailable'
            ? '[llmo-8301] primary-site qualification unavailable'
            : '[llmo-8301] primary-site admission rejected',
          sinon.match({ code }),
        );
        expect(log.error).not.to.have.been.called;
      });
    });
  });

  [admitPrimarySiteBinding, writePrimarySiteBinding].forEach((operation) => {
    it(`${operation.name} exposes identical site-scope failures for missing and foreign sites`, async () => {
      const rpc = operation === admitPrimarySiteBinding
        ? 'wrpc_admit_brand_primary_binding' : 'wrpc_write_brand_primary_binding';
      const errors = [];
      for (const message of ['primary_site_not_found', 'primary_site_organization_mismatch']) {
        nock(base).post(`/rpc/${rpc}`).query(true).reply(409, { code: 'PT409', message });
        // eslint-disable-next-line no-await-in-loop
        const error = await operation(params()).catch((failure) => failure);
        errors.push({ code: error.code, status: error.status, message: error.message });
      }
      expect(errors[0]).to.deep.equal(errors[1]);
      expect(errors[0]).to.include({ status: 409, code: 'brand_site_org_mismatch' });
    });
  });

  it('describes an expected qualification gap as unavailable rather than rejected', async () => {
    nock(base).post('/rpc/wrpc_admit_brand_primary_binding').query(true).reply(503, {
      code: 'PT503', message: 'shared_site_qualification_unavailable',
    });
    const failure = await admitPrimarySiteBinding(params()).catch((error) => error);
    expect(failure).to.include({
      code: 'shared_site_qualification_unavailable', status: 503, retryable: true,
    });
    expect(log.warn).to.have.been.calledWith(
      '[llmo-8301] primary-site qualification unavailable',
      sinon.match({ code: 'shared_site_qualification_unavailable' }),
    );
    expect(log.error).not.to.have.been.called;
  });

  [
    null, {}, { admitted: false },
    { admitted: true, expected_updated_at: 1, qualification_revision: null },
    { admitted: true, expected_updated_at: 'not-a-timestamp', qualification_revision: null },
    { admitted: true, expected_updated_at: null, qualification_revision: false },
    { admitted: true, expected_updated_at: null, qualification_revision: ' ' },
  ].forEach((response) => {
    it(`fails closed on incomplete admission ${JSON.stringify(response)}`, async () => {
      nock(base).post('/rpc/wrpc_admit_brand_primary_binding').reply(200, response);
      const error = await admitPrimarySiteBinding(params()).catch((failure) => failure);
      expect(error).to.include({ status: 503, code: 'shared_site_admission_unavailable' });
      expect(log.error).to.have.been.calledOnce;
    });
  });

  [admitPrimarySiteBinding, writePrimarySiteBinding].forEach((operation) => {
    [
      'invalid_primary_binding_args',
      'unsupported_metadata',
      'invalid_provisioning_metadata',
    ].forEach((message) => {
      it(`${operation.name} treats deterministic validation ${message} as non-retryable`, async () => {
        const rpc = operation === admitPrimarySiteBinding
          ? 'wrpc_admit_brand_primary_binding' : 'wrpc_write_brand_primary_binding';
        nock(base).post(`/rpc/${rpc}`).query(true).reply(400, {
          code: '22023', message, details: 'private-validation-detail',
        });
        const error = await operation(params()).catch((failure) => failure);
        expect(error).to.include({
          status: 503, code: 'shared_site_admission_unavailable', retryable: false,
        });
        expect(error.message).not.to.include(message);
        expect(error.message).not.to.include('22023');
        expect(error.message).not.to.include('private-validation-detail');
        expect(log.error).to.have.been.calledOnce;
      });
    });

    it(`${operation.name} keeps upstream values out of logs and error causes`, async () => {
      const rpc = operation === admitPrimarySiteBinding
        ? 'wrpc_admit_brand_primary_binding' : 'wrpc_write_brand_primary_binding';
      nock(base).post(`/rpc/${rpc}`).query(true).reply(503, {
        code: '53300',
        message: 'private-upstream-message',
        details: 'private-upstream-details',
        hint: 'private-upstream-hint',
      });
      const error = await operation(params()).catch((failure) => failure);
      expect(error).to.include({
        status: 503, code: 'shared_site_admission_unavailable', retryable: true,
      });
      expect(JSON.stringify(log.error.firstCall.args)).not.to.include('private-upstream');
      expect(error).not.to.have.property('cause');
      expect(JSON.stringify(error)).not.to.include('private-upstream');
      expect(log.error.firstCall.args[1]).to.include({ causeCode: '53300' });
    });

    it(`${operation.name} keeps transient SQL failures retryable and sanitized`, async () => {
      const rpc = operation === admitPrimarySiteBinding
        ? 'wrpc_admit_brand_primary_binding' : 'wrpc_write_brand_primary_binding';
      nock(base).post(`/rpc/${rpc}`).query(true).reply(503, {
        code: '53300', message: 'private-connection-exhaustion-detail',
      });
      const error = await operation(params()).catch((failure) => failure);
      expect(error).to.include({
        status: 503, code: 'shared_site_admission_unavailable', retryable: true,
      });
      expect(error.message).not.to.include('private-connection-exhaustion-detail');
    });

    ['PGRST202', '42883'].forEach((code) => {
      it(`${operation.name} reports missing capability ${code} as non-retryable`, async () => {
        const rpc = operation === admitPrimarySiteBinding
          ? 'wrpc_admit_brand_primary_binding' : 'wrpc_write_brand_primary_binding';
        nock(base).post(`/rpc/${rpc}`).query(true).reply(404, {
          code, message: 'private-admission-provider-detail',
        });
        const error = await operation(params()).catch((failure) => failure);
        expect(error).to.include({
          status: 503, code: 'shared_site_admission_unavailable', retryable: false,
        });
        expect(error.message).not.to.include('private-admission-provider-detail');
        expect(log.error).to.have.been.calledOnce;
      });
    });
  });

  it('retains constraint errors for the existing storage conflict mappings', async () => {
    const error = { code: '23505', message: 'duplicate key violates uq_brand_name_per_org' };
    nock(base).post('/rpc/wrpc_write_brand_primary_binding').query(true).reply(409, error);
    expect(await writePrimarySiteBinding(params({ operation: 'create' }))).to.deep.equal({
      data: null, error,
    });
  });

  [admitPrimarySiteBinding, writePrimarySiteBinding].forEach((operation) => {
    [undefined, null].forEach((environment) => {
      it(`${operation.name} ignores ambient environment when the trusted value is ${environment}`, async () => {
        const env = sinon.stub(process, 'env').value({
          ...process.env, AWS_ENV: 'ambient-review-test',
        });
        const rpc = operation === admitPrimarySiteBinding
          ? 'wrpc_admit_brand_primary_binding' : 'wrpc_write_brand_primary_binding';
        let request;
        nock(base).post(`/rpc/${rpc}`, (body) => {
          request = body;
          return true;
        }).query(true).reply(503, {
          code: 'PT503', message: 'shared_site_qualification_unavailable',
        });
        try {
          const error = await operation(params({ environment })).catch((failure) => failure);
          expect(request.p_environment).to.equal(null);
          expect(error).to.include({
            status: 503, code: 'shared_site_qualification_unavailable', retryable: true,
          });
        } finally {
          env.restore();
        }
      });
    });

    it(`${operation.name} fails closed without an RPC-capable client`, async () => {
      const error = await operation(params({ postgrestClient: {} })).catch((failure) => failure);
      expect(error).to.include({
        status: 503, code: 'shared_site_admission_unavailable', retryable: false,
      });
      expect(log.error).to.have.been.calledOnce;
    });

    it(`${operation.name} reports transport exceptions without a direct-write fallback`, async () => {
      const client = { rpc: sinon.stub().throws(new Error('private-transport-detail')) };
      const error = await operation(params({ postgrestClient: client }))
        .catch((failure) => failure);
      expect(error).to.include({
        status: 503, code: 'shared_site_admission_unavailable', retryable: true,
      });
      expect(error.message).not.to.include('private-transport-detail');
      expect(log.error).to.have.been.calledOnce;
    });
  });

  it('classifies only known, typed domain errors for the Serenity response boundary', () => {
    expect(isPrimarySiteAdmissionError(Object.assign(new Error('denied'), {
      code: 'shared_site_not_eligible', status: 409,
    }))).to.equal(true);
    [
      null, {}, new Error('untyped'),
      Object.assign(new Error('private-upstream-detail'), { code: 'upstream', status: 409 }),
      Object.assign(new Error('private-upstream-detail'), {
        code: 'shared_site_not_eligible', status: 500,
      }),
    ].forEach((error) => expect(isPrimarySiteAdmissionError(error)).to.equal(false));
  });
});
