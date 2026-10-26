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
import nock from 'nock';
import esmock from 'esmock';
import DrsClient from '@adobe-aem-sites/spacecat-shared-drs-client';

const SITE = '22222222-2222-4222-8222-222222222222';
const ORG = '11111111-1111-4111-8111-111111111111';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const BASE = 'https://drs-schedule-seam.test';

describe('prompt reconciliation through the actual DRS client', () => {
  let sandbox;
  let module;
  let Controller;
  let identity;
  let binding;
  let primary;
  let log;
  let say;
  let requests;
  let params;
  const brand = { id: A, baseSiteId: SITE, status: 'active' };
  const site = { getId: () => SITE, getOrganizationId: () => ORG };

  before(async () => {
    const target = await esmock('../../src/support/brand-execution-target.js', {
      '../../src/support/brands-storage.js': {
        getBrandIdentity: (...args) => identity(...args),
        readPrimarySiteExecutionBinding: (...args) => binding(...args),
      },
    });
    const mocks = {
      '../../src/support/brands-storage.js': {
        getBrandBySite: (...args) => primary(...args),
      },
      '../../src/support/brand-execution-target.js': {
        resolveLegacyBrandExecutionTarget: target.resolveLegacyBrandExecutionTarget,
      },
    };
    module = await esmock('../../src/support/prompt-suggestion-schedules.js', mocks);
    Controller = (await esmock('../../src/controllers/llmo/prompt-suggestion-schedules.js', {
      '../../src/support/access-control-util.js': {
        default: { fromContext: () => ({ hasAdminAccess: () => true }) },
      },
      '../../src/support/prompt-suggestion-schedules.js': {
        ...module, isPayingLlmoSite: async () => true,
      },
    })).default;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    identity = sandbox.stub().resolves(brand);
    binding = sandbox.stub().resolves({ count: 1, brand });
    primary = sandbox.stub().resolves(brand);
    log = {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    };
    say = sandbox.stub();
    requests = [];
    params = {
      drsClient: new DrsClient({ apiBaseUrl: BASE, apiKey: 'test-key' }, log),
      context: { dataAccess: { services: { postgrestClient: { from() {} } } } },
      site,
      siteId: SITE,
      brandId: A,
      isPaying: true,
      log,
      say,
    };
  });

  afterEach(() => {
    nock.cleanAll();
    sandbox.restore();
  });

  function serveCreate(payload, status = 201, times = 3) {
    return nock(BASE).post('/schedules').times(times).reply((uri, body) => {
      requests.push(body);
      return [status, typeof payload === 'function' ? payload(body) : payload];
    });
  }

  function admitted(body, overrides = {}) {
    return {
      schedule_id: `schedule-${body.job_config.provider_ids[0]}`,
      admission: 'created',
      schedule: {
        site_id: SITE, brand_id: A, enabled: 'true', suppressed: 'false',
      },
      ...overrides,
    };
  }

  [A, B].forEach((firstSibling) => {
    it(`blocks shared-site execution with ${firstSibling} ordered first`, async () => {
      binding.resolves({ count: 2, brand: { ...brand, id: firstSibling } });
      const create = sandbox.spy(params.drsClient, 'createSchedule');
      const result = await module.ensurePromptSuggestionSchedules(params);
      expect(result.allSucceeded).to.equal(false);
      result.results.forEach((r) => {
        expect(r.code, r.providerId).to.equal('brand_target_consumer_unsupported');
      });
      expect(identity.firstCall.args.slice(0, 2)).to.deep.equal([ORG, A]);
      expect(create).not.to.have.been.called;
    });
  });

  it('does not replace a missing selected brand with a sibling', async () => {
    identity.resolves(null);
    const result = await module.ensurePromptSuggestionSchedules(params);
    result.results.forEach((r) => expect(r.code, r.providerId).to.equal('brand_target_invalid'));
    expect(binding).not.to.have.been.called;
    expect(log.warn).to.have.been.calledOnce;
    expect(log.error).not.to.have.been.called;
  });

  it('distinguishes retryable target lookup failure before any submission', async () => {
    identity.rejects(new Error('storage unavailable'));
    const result = await module.ensurePromptSuggestionSchedules(params);
    result.results.forEach((r) => expect(r, r.providerId).to.include({
      upstreamStatus: 503, retryable: true, executionUncertain: false,
    }));
    expect(log.error).to.have.been.calledOnce;
  });

  it('does not expose arbitrary lookup error codes or non-HTTP statuses', async () => {
    delete params.site;
    params.context.dataAccess.Site = {
      findById: sandbox.stub().rejects(Object.assign(new Error('lookup failed'), {
        code: 20, status: '503',
      })),
    };
    const result = await module.ensurePromptSuggestionSchedules(params);
    result.results.forEach((r) => {
      expect(r.code, r.providerId).to.equal(undefined);
      expect(r.upstreamStatus, r.providerId).to.equal(undefined);
      expect(r.executionUncertain, r.providerId).to.equal(false);
    });
    expect(requests).to.have.length(0);
  });

  it('retains the published no-brand request and registration behavior', async () => {
    const http = serveCreate((body) => admitted(body));
    delete params.brandId;
    const result = await module.ensurePromptSuggestionSchedules(params);
    expect(http.isDone()).to.equal(true);
    expect(result.allSucceeded).to.equal(true);
    expect(requests.every((r) => !Object.hasOwn(r, 'brand_id'))).to.equal(true);
    result.results.forEach((r) => expect(r.status, r.providerId).to.equal('created'));
  });

  [
    { flag: undefined, enabled: false },
    { flag: 'false', enabled: false },
    { flag: '1', enabled: false },
    { flag: '', enabled: false },
    { flag: ' TRUE ', enabled: true },
    { flag: true, enabled: true },
  ].forEach(({ flag, enabled }) => {
    it(`keeps operator targeting independent of the automatic flag=${String(flag)}`, async () => {
      params.context.env = { DRS_EXPLICIT_BRAND_SCHEDULES: flag };
      params.brandId = ` ${A.toUpperCase()} `;
      const http = serveCreate((body) => admitted(body));
      const result = await module.ensurePromptSuggestionSchedules(params);
      expect(http.isDone()).to.equal(true);
      expect(result.allSucceeded).to.equal(true);
      expect(requests).to.have.length(3);
      expect(requests.every((r) => r.brand_id === A)).to.equal(true);
      expect(primary).not.to.have.been.called;
      expect(identity.firstCall.args.slice(0, 2)).to.deep.equal([ORG, A]);
    });

    it(`selects an automatic brand only when the flag=${String(flag)} is true`, async () => {
      params.context.env = { DRS_EXPLICIT_BRAND_SCHEDULES: flag };
      delete params.brandId;
      const http = serveCreate((body) => admitted(body));
      const result = await module.ensurePromptSuggestionSchedules(params);
      expect(http.isDone()).to.equal(true);
      expect(result.allSucceeded).to.equal(true);
      expect(primary).to.have.been.calledOnce;
      expect(identity.callCount).to.equal(enabled ? 1 : 0);
      expect(binding.callCount).to.equal(enabled ? 1 : 0);
      requests.forEach((request) => {
        if (enabled) {
          expect(request.brand_id).to.equal(A);
        } else {
          expect(request).not.to.have.property('brand_id');
        }
      });
    });
  });

  it('does not replace an explicit sibling selector with the automatic primary', async () => {
    params.context.env = { DRS_EXPLICIT_BRAND_SCHEDULES: 'true' };
    params.brandId = B;
    identity.resolves({ ...brand, id: B });
    const result = await module.ensurePromptSuggestionSchedules(params);
    expect(primary).not.to.have.been.called;
    expect(identity.firstCall.args.slice(0, 2)).to.deep.equal([ORG, B]);
    result.results.forEach((r) => expect(r.code).to.equal('brand_target_consumer_unsupported'));
    expect(requests).to.have.length(0);
  });

  it('rechecks unique-primary admission for an automatically selected brand', async () => {
    params.context.env = { DRS_EXPLICIT_BRAND_SCHEDULES: 'true' };
    delete params.brandId;
    binding.resolves({ count: 2, brand });
    const result = await module.ensurePromptSuggestionSchedules(params);
    result.results.forEach((r) => expect(r).to.include({
      code: 'brand_target_consumer_unsupported', executionUncertain: false, retryable: false,
    }));
    expect(requests).to.have.length(0);
  });

  it('does not downgrade a missing automatic primary id to a legacy request', async () => {
    params.context.env = { DRS_EXPLICIT_BRAND_SCHEDULES: 'true' };
    delete params.brandId;
    primary.resolves({ ...brand, id: undefined });
    const result = await module.ensurePromptSuggestionSchedules(params);
    result.results.forEach((r) => expect(r.code).to.equal('brand_target_invalid'));
    expect(identity).not.to.have.been.called;
    expect(requests).to.have.length(0);
  });

  it('keeps automatic pre-submit lookup failures retryable without submission', async () => {
    params.context.env = { DRS_EXPLICIT_BRAND_SCHEDULES: 'true' };
    delete params.brandId;
    identity.rejects(new Error('identity unavailable'));
    const result = await module.ensurePromptSuggestionSchedules(params);
    result.results.forEach((r) => expect(r).to.include({
      code: 'brand_target_lookup_unavailable',
      executionUncertain: false,
      retryable: true,
      upstreamStatus: 503,
    }));
    expect(requests).to.have.length(0);
  });

  it('retains automatic post-submit verification failure evidence without a retry', async () => {
    params.context.env = { DRS_EXPLICIT_BRAND_SCHEDULES: 'true' };
    delete params.brandId;
    const http = serveCreate((body) => admitted(body, {
      schedule: { site_id: SITE, brand_id: B, enabled: 'true' },
    }));
    const result = await module.ensurePromptSuggestionSchedules(params);
    expect(http.isDone()).to.equal(true);
    expect(requests).to.have.length(3);
    result.results.forEach((r) => expect(r).to.include({
      code: 'DRS_SCHEDULE_UNVERIFIED', executionUncertain: true, retryable: false,
    }));
    expect(log.error).to.have.been.calledWithMatch('status=DRS_SCHEDULE_UNVERIFIED');
  });

  describe('published client 1.18.0', () => {
    [false, true].forEach((enabled) => {
      it(`threads automatic flag=${enabled} through the API controller and actual client`, async () => {
        const http = serveCreate((body) => admitted(body));
        const context = {
          ...params.context,
          params: { siteId: SITE },
          data: {},
          env: { DRS_EXPLICIT_BRAND_SCHEDULES: String(enabled) },
          log,
          drsClient: params.drsClient,
        };
        context.dataAccess.Site = { findById: async () => site };
        const response = await Controller(context).createSchedules(context);
        const body = await response.json();
        expect(response.status).to.equal(200);
        expect(body.allSucceeded).to.equal(true);
        expect(http.isDone()).to.equal(true);
        expect(requests).to.have.length(3);
        requests.forEach((request) => {
          if (enabled) {
            expect(request.brand_id).to.equal(A);
          } else {
            expect(request).not.to.have.property('brand_id');
          }
        });
      });
    });

    it('preserves partial execution through the API controller and actual HTTP client', async () => {
      const http = serveCreate((body) => admitted(body, {
        triggered_jobs: [{ job_id: 'queued-A' }], trigger_error: 'one provider failed',
      }));
      const context = {
        ...params.context,
        params: { siteId: SITE },
        data: { brandId: A },
        env: {},
        log,
        drsClient: params.drsClient,
      };
      context.dataAccess.Site = { findById: async () => site };
      const response = await Controller(context).createSchedules(context);
      const body = await response.json();
      expect(http.isDone()).to.equal(true);
      expect(response.status).to.equal(200);
      expect(body.allSucceeded).to.equal(false);
      body.results.forEach((r) => {
        expect(r, r.providerId).to.include({ status: 'partial', triggerError: 'trigger_failed' });
        expect(r.triggeredJobs).to.deep.equal([{ job_id: 'queued-A' }]);
      });
      expect(requests.every((r) => r.brand_id === A)).to.equal(true);
    });

    it('blocks explicit trial execution instead of silently submitting a site-only job', async () => {
      const submit = sandbox.spy(params.drsClient, 'submitJob');
      const result = await module.ensurePromptSuggestionSchedules({ ...params, isPaying: false });
      result.results.forEach((r) => {
        expect(r).to.include({
          status: 'failed',
          code: 'brand_target_consumer_unsupported',
          retryable: false,
          executionUncertain: false,
        });
      });
      expect(submit).not.to.have.been.called;
      expect(log.error).not.to.have.been.called;
      expect(log.warn).to.have.been.calledOnce;
      expect(say).not.to.have.been.calledWithMatch('verify accepted work');
    });

    it('rejects unsupported explicit trial work without a retryable target lookup', async () => {
      identity.rejects(new Error('identity unavailable'));
      const result = await module.ensurePromptSuggestionSchedules({ ...params, isPaying: false });
      result.results.forEach((r) => expect(r, r.providerId).to.include({
        code: 'brand_target_consumer_unsupported',
        upstreamStatus: 409,
        retryable: false,
        executionUncertain: false,
      }));
      expect(identity).not.to.have.been.called;
      expect(binding).not.to.have.been.called;
      expect(requests).to.have.length(0);
    });

    it('reports accepted jobs on a suppressed schedule as a state conflict, not a no-op', async () => {
      serveCreate((body) => admitted(body, {
        admission: 'suppressed',
        schedule: {
          site_id: SITE, brand_id: A, enabled: 'false', suppressed: 'true',
        },
        triggered_jobs: [{ job_id: 'unexpectedly-accepted' }],
      }), 200);
      const result = await module.ensurePromptSuggestionSchedules(params);
      expect(result.allSucceeded).to.equal(false);
      result.results.forEach((r) => {
        expect(r, r.providerId).to.include({ error: 'execution-state-conflict', triggered: true });
        expect(r.triggeredJobs).to.have.length(1);
      });
      expect(log.error).to.have.been.calledWithMatch('accepted jobs despite disabled/suppressed');
    });

    it('wires the canonical explicit UUID and providers through actual reconciliation', async () => {
      const http = serveCreate((body) => admitted(body, {
        triggered_jobs: [{ job_id: 'queued-A' }], trigger_error: null,
      }));
      params.brandId = ` ${A.toUpperCase()} `;
      const result = await module.ensurePromptSuggestionSchedules(params);
      expect(http.isDone()).to.equal(true);
      expect(requests).to.have.length(3);
      expect(requests.every((r) => r.brand_id === A && r.site_id === SITE)).to.equal(true);
      expect(requests.every((r) => r.trigger_immediately === true)).to.equal(true);
      expect(requests.map((r) => r.job_config.provider_ids)).to.deep.equal(
        module.PROMPT_SUGGESTION_PIPELINES.map(({ providerId }) => [providerId]),
      );
      result.results.forEach((r) => expect(r, r.providerId).to.include({
        status: 'created', triggered: true, triggerError: null,
      }));
      expect(result.allSucceeded).to.equal(true);
      expect(log.error).not.to.have.been.called;
    });

    it('preserves accepted jobs plus an error without retry or a second trigger', async () => {
      const http = serveCreate((body) => admitted(body, {
        triggered_jobs: [{ job_id: 'accepted-A' }], trigger_error: 'second submission failed',
      }));
      const result = await module.ensurePromptSuggestionSchedules(params);
      expect(http.isDone()).to.equal(true);
      expect(requests).to.have.length(3);
      expect(result.allSucceeded).to.equal(false);
      result.results.forEach((r) => {
        expect(r).to.include({ status: 'partial', triggered: true, alreadyExisted: false });
        expect(r.triggeredJobs).to.deep.equal([{ job_id: 'accepted-A' }]);
        expect(r.triggerError).to.equal('trigger_failed');
      });
      expect(log.error).to.have.been.calledThrice;
      expect(say).to.have.been.calledWithMatch('verify before retrying');
    });

    it('keeps automatically selected accepted jobs visible after a partial failure', async () => {
      params.context.env = { DRS_EXPLICIT_BRAND_SCHEDULES: 'true' };
      delete params.brandId;
      const http = serveCreate((body) => admitted(body, {
        triggered_jobs: [{ job_id: 'accepted-A' }], trigger_error: 'one submission failed',
      }));
      const result = await module.ensurePromptSuggestionSchedules(params);
      expect(http.isDone()).to.equal(true);
      expect(requests).to.have.length(3);
      expect(result.allSucceeded).to.equal(false);
      result.results.forEach((r) => {
        expect(r).to.include({ status: 'partial', triggerError: 'trigger_failed' });
        expect(r.triggeredJobs).to.deep.equal([{ job_id: 'accepted-A' }]);
      });
      expect(log.error).to.have.been.calledThrice;
    });

    it('reports a failed first run separately from successful registration', async () => {
      serveCreate((body) => admitted(body, { trigger_error: 'submission failed' }));
      const result = await module.ensurePromptSuggestionSchedules(params);
      expect(result.allSucceeded).to.equal(false);
      result.results.forEach((r) => expect(r, r.providerId).to.include({
        status: 'trigger-failed', alreadyExisted: false, triggered: false,
      }));
    });

    it('verifies the published no-trigger vocabulary without a reconciliation switch', async () => {
      const http = serveCreate((body) => admitted(body), 201, 1);
      const { providerId, cadence } = module.PROMPT_SUGGESTION_PIPELINES[0];
      const result = await params.drsClient.createSchedule({
        siteId: SITE,
        brandId: A,
        providerIds: [providerId],
        cadence,
        triggerImmediately: false,
      });
      expect(http.isDone()).to.equal(true);
      expect(requests).to.have.length(1);
      expect(requests[0]).to.include({ brand_id: A, trigger_immediately: false });
      expect(result).to.include({
        triggerOutcome: 'not_requested', triggered: false, alreadyExisted: false,
      });
      expect(result.triggeredJobs).to.deep.equal([]);
    });

    ['disabled', 'suppressed'].forEach((state) => {
      it(`preserves automatic ${state} evidence and warns without triggering`, async () => {
        params.context.env = { DRS_EXPLICIT_BRAND_SCHEDULES: 'true' };
        delete params.brandId;
        const http = serveCreate((body) => admitted(body, {
          idempotent: true,
          admission: state === 'suppressed' ? 'suppressed' : 'existing',
          schedule: {
            site_id: SITE,
            brand_id: A,
            enabled: state !== 'disabled',
            suppressed: state === 'suppressed',
          },
        }), 200);
        const result = await module.ensurePromptSuggestionSchedules(params);
        expect(http.isDone()).to.equal(true);
        expect(result.allSucceeded).to.equal(true);
        result.results.forEach((r) => expect(r).to.include({
          status: state, alreadyExisted: true, triggered: false,
        }));
        expect(log.warn).to.have.been.calledThrice;
        expect(requests).to.have.length(3);
        expect(requests.every((r) => r.brand_id === A)).to.equal(true);
      });

      it(`preserves ${state} evidence and addresses only A`, async () => {
        serveCreate((body) => admitted(body, {
          idempotent: true,
          admission: state === 'suppressed' ? 'suppressed' : 'existing',
          schedule: {
            site_id: SITE,
            brand_id: A,
            enabled: state === 'disabled' ? 'false' : 'true',
            suppressed: state === 'suppressed' ? 'true' : 'false',
          },
        }), 200);
        const result = await module.ensurePromptSuggestionSchedules(params);
        expect(result.allSucceeded).to.equal(true);
        result.results.forEach((r) => expect(r, r.providerId).to.include({
          status: state, alreadyExisted: true, triggered: false,
        }));
        expect(requests).to.have.length(3);
        expect(requests.every((r) => r.brand_id === A)).to.equal(true);
      });

      it(`keeps authoritative ${state} precedence over a skipped-run diagnostic`, async () => {
        serveCreate((body) => admitted(body, {
          idempotent: true,
          admission: state === 'suppressed' ? 'suppressed' : 'existing',
          schedule: {
            site_id: SITE,
            brand_id: A,
            enabled: state !== 'disabled',
            suppressed: state === 'suppressed',
          },
          trigger_error: 'run intentionally skipped',
        }), 200);
        const result = await module.ensurePromptSuggestionSchedules(params);
        expect(result.allSucceeded).to.equal(true);
        result.results.forEach((r) => {
          expect(r).to.include({
            status: state, triggered: false, triggerOutcome: `skipped_${state}`,
          });
        });
        expect(log.error).not.to.have.been.called;
      });
    });

    [false, true].forEach((accepted) => {
      it(`reports a superseded legacy schedule with accepted jobs=${accepted}`, async () => {
        serveCreate((body) => admitted(body, {
          superseded: true,
          triggered_jobs: accepted ? [{ job_id: 'replacement-job' }] : [],
        }), 200);
        const result = await module.ensurePromptSuggestionSchedules(params);
        expect(result.allSucceeded).to.equal(true);
        result.results.forEach((r) => {
          expect(r).to.include({
            status: 'already-existed', superseded: true, triggered: accepted,
          });
          expect(r.triggeredJobs).to.deep.equal(accepted ? [{ job_id: 'replacement-job' }] : []);
        });
        expect(requests).to.have.length(3);
      });
    });

    it('projects public acknowledgements and bounds upstream diagnostics in logs', async () => {
      const detail = `upstream-detail:\r\n${'x'.repeat(1000)}`;
      serveCreate((body) => admitted(body, {
        triggered_jobs: [
          { job_id: 'accepted-A', internal_metadata: 'do-not-return' },
          { job_id: 42, internal_metadata: 'do-not-return' },
          { internal_metadata: 'do-not-return' },
        ],
        trigger_error: detail,
      }));
      const result = await module.ensurePromptSuggestionSchedules(params);
      result.results.forEach((r) => {
        expect(r).to.include({ status: 'partial', triggerError: 'trigger_failed' });
        expect(r.triggeredJobs).to.deep.equal([{ job_id: 'accepted-A' }, {}, {}]);
      });
      log.error.getCalls().forEach(({ args }) => {
        expect(args[0]).not.to.include(detail);
        expect(args[0].length).to.be.lessThan(900);
        expect(args[0]).not.to.match(/[\r\n]/);
      });
    });

    [
      { label: 'missing site', schedule: { brand_id: A, enabled: 'true' } },
      { label: 'wrong site', schedule: { site_id: B, brand_id: A, enabled: 'true' } },
      { label: 'missing brand', schedule: { site_id: SITE, enabled: 'true' } },
      { label: 'sibling brand', schedule: { site_id: SITE, brand_id: B, enabled: 'true' } },
      { label: 'missing admission', admission: undefined },
      { label: 'invalid admission', admission: 'unknown' },
    ].forEach(({ label, ...overrides }) => {
      it(`rejects ${label} without claiming no jobs were submitted`, async () => {
        serveCreate((body) => admitted(body, overrides));
        const result = await module.ensurePromptSuggestionSchedules(params);
        expect(result.allSucceeded).to.equal(false);
        result.results.forEach((r) => {
          expect(r, r.providerId).to.include({
            code: 'DRS_SCHEDULE_UNVERIFIED', executionUncertain: true, retryable: false,
          });
          expect(r.scheduleId).to.be.a('string').and.not.empty;
        });
        expect(requests).to.have.length(3);
      });
    });

    it('verifies legacy 409 by read-back, preserving disabled state', async () => {
      serveCreate({ existing_schedule_id: 'existing-A' }, 409);
      const read = nock(BASE).get(`/schedules/${SITE}/existing-A`).times(3).reply(200, {
        schedule: {
          site_id: SITE, brand_id: A, enabled: 'false', suppressed: 'false',
        },
      });
      const result = await module.ensurePromptSuggestionSchedules(params);
      expect(read.isDone()).to.equal(true);
      result.results.forEach((r) => expect(r, r.providerId).to.include({
        alreadyExisted: true, status: 'disabled',
      }));
      expect(requests).to.have.length(3);
    });

    it('keeps a failed read-back execution-uncertain instead of retrying POST', async () => {
      serveCreate({ existing_schedule_id: 'existing-A' }, 409);
      nock(BASE).get(`/schedules/${SITE}/existing-A`).times(3).reply(503, { error: 'unavailable' });
      const result = await module.ensurePromptSuggestionSchedules(params);
      result.results.forEach((r) => expect(r, r.providerId).to.include({
        executionUncertain: true, retryable: false, upstreamStatus: 503,
      }));
      expect(requests).to.have.length(3);
    });

    it('does not retry an ambiguous transport failure or report that nothing ran', async () => {
      const http = nock(BASE).post('/schedules').times(3).replyWithError('connection reset');
      const result = await module.ensurePromptSuggestionSchedules(params);
      expect(http.isDone()).to.equal(true);
      result.results.forEach((r) => expect(r, r.providerId).to.include({
        executionUncertain: true, retryable: false,
      }));
      expect(log.error).to.have.been.calledThrice;
    });

    it('rejects an unverifiable legacy 409 without adopting the sibling read-back', async () => {
      serveCreate({ existing_schedule_id: 'existing-B' }, 409);
      nock(BASE).get(`/schedules/${SITE}/existing-B`).times(3).reply(200, {
        schedule: {
          site_id: SITE, brand_id: B, enabled: 'true', suppressed: 'false',
        },
      });
      const result = await module.ensurePromptSuggestionSchedules(params);
      result.results.forEach((r) => expect(r, r.providerId).to.include({
        code: 'DRS_SCHEDULE_UNVERIFIED', executionUncertain: true, retryable: false,
      }));
    });

    [422, 503].forEach((status) => {
      it(`reports HTTP ${status} distinctly without automatic execution retries`, async () => {
        serveCreate({ error: 'rejected' }, status);
        const result = await module.ensurePromptSuggestionSchedules(params);
        result.results.forEach((r) => expect(r, r.providerId).to.include({
          upstreamStatus: status, executionUncertain: true, retryable: false,
        }));
        expect(requests).to.have.length(3);
      });
    });

    it('reconciles existing schedules on retry without duplicate accepted jobs', async () => {
      let accepted = 0;
      const existing = new Set();
      serveCreate((body) => {
        const provider = body.job_config.provider_ids[0];
        const idempotent = existing.has(provider);
        existing.add(provider);
        if (!idempotent) {
          accepted += 1;
        }
        return admitted(body, {
          idempotent,
          admission: idempotent ? 'existing' : 'created',
          triggered_jobs: idempotent ? [] : [{ job_id: `queued-${provider}` }],
        });
      }, 200, 6);
      await module.ensurePromptSuggestionSchedules(params);
      const retried = await module.ensurePromptSuggestionSchedules(params);
      expect(accepted).to.equal(3);
      expect(requests).to.have.length(6);
      retried.results.forEach((r) => expect(r, r.providerId).to.include({
        status: 'already-existed', triggerOutcome: 'not_triggered', triggered: false,
      }));
    });
  });
});
