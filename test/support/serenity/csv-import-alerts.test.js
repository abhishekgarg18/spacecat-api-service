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
import esmock from 'esmock';
import { createAlertStore } from './csv-import-alert-store.js';
import { claimClientCsvImportAlert } from '../../../src/support/serenity/csv-import-alert-claim.js';

describe('Serenity CSV import alerts', () => {
  let sandbox;
  let alerts;
  let postSlackMessage;
  let store;
  let reportContext;
  const env = {
    SERENITY_CSV_IMPORT_ALERTS_ENABLED: 'true',
    SERENITY_CSV_IMPORT_ALERTS_SLACK_CHANNEL_ID: 'C0AB3QKTPD3',
    SERENITY_CSV_IMPORT_ALERTS_MENTION: '<!subteam^GROUP>',
    SLACK_BOT_TOKEN: 'xoxb-test',
  };
  const report = {
    schemaVersion: 1,
    kind: 'failed',
    operationId: '12345678-1234-1234-1234-123456789012',
    path: 'sync',
    outcome: 'prepareFailed',
  };
  const enrichment = {
    orgId: 'org',
    orgName: '`<bad>&',
    brandId: 'brand',
    brandName: 'A&B',
    workspaceMode: 'flat',
    source: 'client',
  };

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    postSlackMessage = sandbox.stub().resolves({ channel: 'C0AB3QKTPD3', ts: '171.1' });
    alerts = await esmock('../../../src/support/serenity/csv-import-alerts.js', {
      '../../../src/utils/slack/base.js': { postSlackMessage },
    });
    store = createAlertStore();
    reportContext = store.createContext();
    const { reportCsvImport } = alerts;
    alerts = {
      ...alerts,
      reportCsvImport: (payload, tenant, config, log, ctx = reportContext) => (
        reportCsvImport(payload, tenant, config, log, ctx)
      ),
    };
    alerts.clearCsvImportAlertState();
  });

  afterEach(() => sandbox.restore());

  it('always logs the report, escapes customer names, and mentions the engineering group', async () => {
    const log = { error: sandbox.stub(), info: sandbox.stub() };
    await alerts.reportCsvImport(report, { ...enrichment, source: 'runner' }, env, log);
    expect(log.error.firstCall.args[0]).to.equal('SERENITY_CSV_IMPORT_FAILED');
    expect(postSlackMessage.calledOnce).to.equal(true);
    const [, message] = postSlackMessage.firstCall.args;
    expect(message).to.contain('<!subteam^GROUP>');
    expect(message).to.contain('&lt;bad&gt;&amp;');
    expect(message).not.to.contain('`<bad>&');
    expect(log.info.lastCall.args[0]).to.equal('SERENITY_CSV_IMPORT_ALERT');
    expect(log.info.lastCall.args[1].result).to.equal('posted');
  });

  it('includes the exact server-owned S3 key in failure alerts without exposing client keys', async () => {
    const key = `serenity/failed-prompt-imports/${'org-'.repeat(10)}/${'brand-'.repeat(10)}/job-123.csv`;
    await alerts.reportCsvImport({
      ...report,
      failureArtifactBucket: 'spacecat-prod-importer',
      failureArtifactKey: key,
    }, { ...enrichment, source: 'runner' }, env);
    const [, message] = postSlackMessage.firstCall.args;
    expect(message).to.contain(key);
    expect(message).to.contain('spacecat-prod-importer');

    postSlackMessage.resetHistory();
    await alerts.reportCsvImport({
      ...report,
      failureArtifactKey: 'private/should-not-be-shown.csv',
    }, enrichment, env);
    expect(postSlackMessage.firstCall.args[1]).not.to.contain('private/should-not-be-shown.csv');

    postSlackMessage.resetHistory();
    await alerts.reportCsvImport({
      ...report,
      operationId: 'op-missing-source',
      failureArtifactKey: 'private/missing-source.csv',
    }, { ...enrichment, source: undefined }, env);
    expect(postSlackMessage.firstCall.args[1]).not.to.contain('private/missing-source.csv');
  });

  it('reports the retained staging key separately when archiving the original CSV fails', async () => {
    await alerts.reportCsvImport({
      ...report,
      stagingBucket: 'spacecat-stage-importer',
      stagingKey: 'serenity/prompt-imports/org/job.csv',
      failureArtifactStatus: 'archive_failed',
      failureArtifactErrorCode: 'S3_UNAVAILABLE',
    }, { ...enrichment, source: 'runner' }, env);

    const [, message] = postSlackMessage.firstCall.args;
    expect(message).to.contain('Original CSV staging object (archive failed)');
    expect(message).to.contain('spacecat-stage-importer');
    expect(message).to.contain('serenity/prompt-imports/org/job.csv');
    expect(message).to.contain('S3_UNAVAILABLE');
  });

  it('does not mention the user group for customer-input failures', async () => {
    await alerts.reportCsvImport({ ...report, outcome: 'serverRejected' }, enrichment, env);
    const [, message] = postSlackMessage.firstCall.args;
    expect(message).not.to.contain('<!subteam^GROUP>');
  });

  it('never mentions engineering on client reports and rejects server-owned client outcomes', async () => {
    await alerts.reportCsvImport(report, enrichment, env);
    expect(postSlackMessage.firstCall.args[1]).not.to.contain('<!subteam^GROUP>');
    expect(await alerts.reportCsvImport({ ...report, outcome: 'stuck' }, enrichment, env)).to.equal('rejected_client_outcome');
    expect(postSlackMessage.callCount).to.equal(1);
  });

  it('allows client-reported serverBusy alerts after suppressing the engineering mention', async () => {
    expect(await alerts.reportCsvImport({ ...report, outcome: 'serverBusy' }, enrichment, env)).to.equal('posted');
    expect(postSlackMessage.calledOnce).to.equal(true);
    expect(postSlackMessage.firstCall.args[1]).not.to.contain('<!subteam^GROUP>');
  });

  it('alerts on a non-terminal sync serverBusy result without an engineering mention', async () => {
    expect(await alerts.reportCsvImport({ ...report, kind: 'pending', outcome: 'serverBusy' }, enrichment, env))
      .to.equal('posted');
    expect(postSlackMessage.calledOnce).to.equal(true);
    expect(postSlackMessage.firstCall.args[1]).not.to.contain('<!subteam^GROUP>');
  });

  it('posts client engineering outcomes without requiring a mention configuration', async () => {
    const withoutMention = { ...env };
    delete withoutMention.SERENITY_CSV_IMPORT_ALERTS_MENTION;
    expect(await alerts.reportCsvImport(report, enrichment, withoutMention)).to.equal('posted');
    expect(postSlackMessage.calledOnce).to.equal(true);
    expect(postSlackMessage.firstCall.args[1]).not.to.contain('<!subteam^GROUP>');
  });

  it('alerts immediately for sync publication-pending outcomes without a mention', async () => {
    const log = { error: sandbox.stub(), info: sandbox.stub(), warn: sandbox.stub() };
    expect(await alerts.reportCsvImport({
      ...report, kind: 'pending', outcome: 'publishPending',
    }, enrichment, env, log)).to.equal('posted');
    expect(log.warn.firstCall.args[0]).to.equal('SERENITY_CSV_IMPORT_PENDING');
    expect(log.error).not.to.have.been.called;
    expect(postSlackMessage.calledOnce).to.equal(true);
    expect(postSlackMessage.firstCall.args[1]).to.contain('ABV CSV import publication pending');
    expect(postSlackMessage.firstCall.args[1]).not.to.contain('ABV CSV import failed');
    expect(postSlackMessage.firstCall.args[1]).not.to.contain('<!subteam^GROUP>');
  });

  it('keeps async pending reports log-only until the server has a terminal result', async () => {
    const log = { error: sandbox.stub(), info: sandbox.stub(), warn: sandbox.stub() };
    expect(await alerts.reportCsvImport({
      ...report, path: 'async', kind: 'pending', outcome: 'submitFailed',
    }, enrichment, env, log)).to.equal('log_only');
    expect(log.warn.firstCall.args[0]).to.equal('SERENITY_CSV_IMPORT_PENDING');
    expect(postSlackMessage).not.to.have.been.called;
  });

  it('does not deduplicate a later terminal failure against an earlier pending alert', async () => {
    expect(await alerts.reportCsvImport({
      ...report, kind: 'pending', outcome: 'publishPending',
    }, enrichment, env)).to.equal('posted');
    expect(await alerts.reportCsvImport({
      ...report, outcome: 'publishFailed',
    }, enrichment, env)).to.equal('posted');
    expect(postSlackMessage.callCount).to.equal(2);
  });

  it('deduplicates only after a successful Slack post', async () => {
    postSlackMessage.onFirstCall().rejects(new Error('Slack unavailable'));
    await alerts.reportCsvImport(report, enrichment, env);
    expect(await alerts.reportCsvImport(report, enrichment, env)).to.equal('posted');
    expect(postSlackMessage.callCount).to.equal(2);
    expect(await alerts.reportCsvImport(report, enrichment, env)).to.equal('deduped');
    expect(postSlackMessage.callCount).to.equal(2);
  });

  it('posts once for concurrent same-key reports from independent module instances and clients', async () => {
    const otherInstance = await esmock('../../../src/support/serenity/csv-import-alerts.js', {
      '../../../src/utils/slack/base.js': { postSlackMessage },
    });
    const results = await Promise.all([
      alerts.reportCsvImport(report, enrichment, env),
      otherInstance.reportCsvImport(report, enrichment, env, undefined, store.createContext()),
    ]);
    expect(results.sort()).to.deep.equal(['deduped', 'posted']);
    expect(postSlackMessage).to.have.been.calledOnce;
    expect([...store.rows.values()][0]).to.include({ status: 'completed' });
  });

  it('keeps different kinds and different tenants/brands eligible across independent clients', async () => {
    const otherInstance = await esmock('../../../src/support/serenity/csv-import-alerts.js', {
      '../../../src/utils/slack/base.js': { postSlackMessage },
    });
    await alerts.reportCsvImport({ ...report, kind: 'pending', outcome: 'publishPending' }, enrichment, env);
    const tenants = [enrichment, { ...enrichment, orgId: 'other-org' }, { ...enrichment, brandId: 'other-brand' }];
    for (const tenant of tenants) {
      // eslint-disable-next-line no-await-in-loop
      expect(await otherInstance.reportCsvImport(report, tenant, env, undefined, store.createContext())).not.to.equal('deduped');
    }
    expect(postSlackMessage.callCount).to.equal(4);
    expect(store.rows.size).to.equal(4);
  });

  it('expires completed claims and abandoned claims without depending on scheduled cleanup', async () => {
    const clock = sandbox.useFakeTimers({ now: Date.now() });
    await alerts.reportCsvImport(report, enrichment, env);
    expect(await alerts.reportCsvImport(report, enrichment, env)).to.equal('deduped');
    clock.tick(alerts.CSV_IMPORT_DEDUP_WINDOW_MS);
    expect(await alerts.reportCsvImport(report, enrichment, env)).to.equal('threaded');
    clock.tick(alerts.CSV_IMPORT_DEDUP_WINDOW_MS);
    await claimClientCsvImportAlert(
      reportContext,
      enrichment,
      report.operationId,
      report.kind,
      alerts.CSV_IMPORT_DEDUP_WINDOW_MS,
    );
    expect(await alerts.reportCsvImport(report, enrichment, env)).to.equal('deduped');
    clock.tick(alerts.CSV_IMPORT_DEDUP_WINDOW_MS);
    expect(await alerts.reportCsvImport(report, enrichment, env)).to.equal('posted');
    expect(postSlackMessage.callCount).to.equal(3);
  });

  it('retries a failed send from a fresh instance after releasing its reservation', async () => {
    postSlackMessage.onFirstCall().rejects(new Error('Slack unavailable'));
    expect(await alerts.reportCsvImport(report, enrichment, env)).to.equal('post_failed');
    expect(store.rows.size).to.equal(0);
    const otherInstance = await esmock('../../../src/support/serenity/csv-import-alerts.js', {
      '../../../src/utils/slack/base.js': { postSlackMessage },
    });
    expect(await otherInstance.reportCsvImport(
      report,
      enrichment,
      env,
      undefined,
      store.createContext(),
    )).to.equal('posted');
    expect(postSlackMessage.callCount).to.equal(2);
  });

  it('fails closed on missing storage or claim errors without posting unguarded', async () => {
    const log = { error: sandbox.stub(), info: sandbox.stub() };
    expect(await alerts.reportCsvImport(report, enrichment, env, log, {})).to.equal('post_failed');
    for (const action of ['delete', 'insert']) {
      store.errorFor = (operation) => (operation === action ? { code: '08006' } : null);
      // eslint-disable-next-line no-await-in-loop
      expect(await alerts.reportCsvImport(report, enrichment, env, log)).to.equal('post_failed');
    }
    expect(postSlackMessage).not.to.have.been.called;
    expect(log.info.lastCall.args[1]).to.include({ reason: 'claim_failed' });
  });

  it('retains acknowledged claims if completion fails and recovers failed releases by TTL', async () => {
    const clock = sandbox.useFakeTimers({ now: Date.now() });
    const log = { error: sandbox.stub(), info: sandbox.stub() };
    store.errorFor = (action) => (action === 'update' ? { code: '08006' } : null);
    expect(await alerts.reportCsvImport(report, enrichment, env, log)).to.equal('posted');
    expect(log.info.calledWith('SERENITY_CSV_IMPORT_ALERT', sinon.match({ result: 'claim_completion_failed' }))).to.equal(true);
    expect(await alerts.reportCsvImport(report, enrichment, env, log)).to.equal('deduped');
    clock.tick(alerts.CSV_IMPORT_DEDUP_WINDOW_MS);
    store.errorFor = (action, filters) => (
      action === 'delete' && filters.some(([field]) => field === 'id') ? { code: '08006' } : null
    );
    postSlackMessage.rejects(new Error('ratelimited'));
    expect(await alerts.reportCsvImport(report, enrichment, env, log)).to.equal('rate_limited');
    expect(log.info.calledWith('SERENITY_CSV_IMPORT_ALERT', sinon.match({ result: 'claim_release_failed' }))).to.equal(true);
    expect(await alerts.reportCsvImport(report, enrichment, env, log)).to.equal('deduped');
    clock.tick(alerts.CSV_IMPORT_DEDUP_WINDOW_MS);
    store.errorFor = () => null;
    postSlackMessage.resolves({ ts: '171.2' });
    expect(await alerts.reportCsvImport(report, enrichment, env, log)).to.equal('posted');
  });

  it('fences stale release/completion from a newer claim after expiry', async () => {
    const clock = sandbox.useFakeTimers({ now: Date.now() });
    const old = await claimClientCsvImportAlert(
      reportContext,
      enrichment,
      report.operationId,
      report.kind,
      alerts.CSV_IMPORT_DEDUP_WINDOW_MS,
    );
    clock.tick(alerts.CSV_IMPORT_DEDUP_WINDOW_MS);
    const replacement = await claimClientCsvImportAlert(
      store.createContext(),
      enrichment,
      report.operationId,
      report.kind,
      alerts.CSV_IMPORT_DEDUP_WINDOW_MS,
    );
    await replacement.complete('new');
    await old.complete('old');
    await old.release();
    expect([...store.rows.values()]).to.have.lengthOf(1);
    expect([...store.rows.values()][0].response).to.deep.equal({ ts: 'new' });
  });

  it('logs only when disabled or not configured', async () => {
    const log = { error: sandbox.stub(), info: sandbox.stub() };
    expect(await alerts.reportCsvImport(report, enrichment, {}, log)).to.equal('disabled');
    expect(await alerts.reportCsvImport(report, enrichment, { SERENITY_CSV_IMPORT_ALERTS_ENABLED: 'true' }, log)).to.equal('log_only');
    expect(log.error.callCount).to.equal(2);
    expect(postSlackMessage.called).to.equal(false);
    expect(store.rows.size).to.equal(0);
  });

  it('threads later alerts for the same org, brand, and outcome without a second mention', async () => {
    const log = { error: sandbox.stub(), info: sandbox.stub() };
    await alerts.reportCsvImport(report, enrichment, env, log);
    await alerts.reportCsvImport({ ...report, operationId: '22345678-1234-1234-1234-123456789012' }, enrichment, env, log);
    expect(postSlackMessage.callCount).to.equal(2);
    expect(postSlackMessage.secondCall.args[3].threadTs).to.equal('171.1');
    expect(postSlackMessage.secondCall.args[1]).not.to.contain('<!subteam^GROUP>');
    expect(log.info.getCalls().at(-1).args[1].result).to.equal('threaded');
  });

  it('enforces per-org budgets and adds the suppressed-count summary after the window', async () => {
    const clock = sandbox.useFakeTimers({ now: Date.now() });
    const log = { error: sandbox.stub(), info: sandbox.stub() };
    for (let index = 0; index < 10; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      await alerts.reportCsvImport({
        ...report,
        operationId: `${String(index).padStart(8, '0')}-1234-1234-1234-123456789012`,
      }, enrichment, env, log);
    }
    expect(await alerts.reportCsvImport({
      ...report, operationId: '99999999-1234-1234-1234-123456789012',
    }, enrichment, env, log)).to.equal('budget_suppressed');
    expect(store.rows.size).to.equal(10);
    await alerts.reportCsvImport({
      ...report,
      operationId: '77777777-1234-1234-1234-123456789012',
    }, { ...enrichment, orgId: 'other-org' }, env, log);
    expect(postSlackMessage.lastCall.args[1]).not.to.contain('Prior rate-limited alerts by org');
    clock.tick(10 * 60 * 1000 + 1);
    await alerts.reportCsvImport({
      ...report, operationId: '88888888-1234-1234-1234-123456789012',
    }, enrichment, env, log);
    expect(postSlackMessage.lastCall.args[1]).to.contain('Prior rate-limited alerts by org: org: 1');
  });

  it('time-boxes Slack posting with an abort signal', async () => {
    const clock = sandbox.useFakeTimers({ now: Date.now() });
    postSlackMessage.callsFake((_channel, _message, _token, { signal }) => (
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      })
    ));
    const pending = alerts.reportCsvImport(report, enrichment, env);
    await clock.tickAsync(2500);
    expect(await pending).to.equal('post_failed');
    expect(postSlackMessage.firstCall.args[3].signal.aborted).to.equal(true);
  });

  it('never posts server-fallback reports to Slack', async () => {
    const log = { error: sandbox.stub(), info: sandbox.stub() };
    expect(await alerts.reportCsvImport(report, { ...enrichment, source: 'server' }, env, log)).to.equal('log_only');
    expect(postSlackMessage.called).to.equal(false);
    expect(log.info.lastCall.args[1].result).to.equal('log_only');
  });

  it('maps async terminal states to the CSV failure taxonomy', () => {
    expect(alerts.classifyPromptImportOutcome({ status: 'FAILED', error: { code: 'JOB_FAILED' } }))
      .to.deep.equal({ outcome: 'jobFailed', errorCode: 'JOB_FAILED' });
    expect(alerts.classifyPromptImportOutcome({
      status: 'COMPLETED', result: { outcome: 'PARTIAL_FAILURE', failed: [{ text: 'x' }] },
    })).to.deep.equal({ outcome: 'partialFailure', errorCode: undefined });
    expect(alerts.classifyPromptImportOutcome({
      status: 'COMPLETED', result: { outcome: 'PARTIAL_FAILURE', failed: [], published: false },
    })).to.deep.equal({ outcome: 'publishUnconfirmed', errorCode: undefined });
    expect(alerts.classifyPromptImportOutcome({
      status: 'FAILED', error: { code: 'quotaExceeded' },
    })).to.deep.equal({ outcome: 'quotaExceeded', errorCode: 'quotaExceeded' });
    expect(alerts.classifyPromptImportOutcome({
      status: 'COMPLETED', result: { outcome: 'SUCCEEDED', published: true },
    })).to.deep.equal({ outcome: null, errorCode: undefined });
  });

  it('atomically claims an async job alert using a conditional row update', async () => {
    const select = sandbox.stub().returns({ data: [{ id: 'job' }], error: null });
    const builder = { select };
    builder.update = sandbox.stub().returns(builder);
    builder.or = sandbox.stub().returns(builder);
    builder.eq = sandbox.stub().returns(builder);
    builder.is = sandbox.stub().returns(builder);
    const from = sandbox.stub().returns(builder);
    const job = {
      getId: () => 'job',
      getStatus: () => 'IN_PROGRESS',
      getMetadata: () => ({ mode: 'promptImport', input: { kind: 'csv' } }),
      setMetadata: sandbox.stub(),
    };
    const context = { dataAccess: { services: { postgrestClient: { from } } } };
    expect(await alerts.claimPromptImportAlert(context, job)).to.equal(true);
    expect(from.calledOnceWith('async_jobs')).to.equal(true);
    expect(builder.is.calledWith('metadata->>csvFailureAlertedAt', null)).to.equal(true);
    expect(builder.eq.calledWith('status', 'IN_PROGRESS')).to.equal(true);
    expect(builder.or.calledOnce).to.equal(true);
    expect(builder.or.firstCall.args[0]).to.match(/metadata->lease\.is\.null/);
    expect(job.setMetadata.calledOnce).to.equal(true);
  });

  it('does not claim alerts for manual prompt imports', async () => {
    const from = sandbox.stub();
    const job = { getMetadata: () => ({ mode: 'promptImport', input: { kind: 'manual' } }) };
    const context = { dataAccess: { services: { postgrestClient: { from } } } };
    expect(await alerts.claimPromptImportAlert(context, job)).to.equal(false);
    expect(from).not.to.have.been.called;
  });
});
