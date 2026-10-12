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
import { ORG_1_ID, ORG_2_ID, BRAND_1_ID } from '../seed-ids.js';

// Real PostgreSQL/PostgREST claims across independent clients and module state.
// Only the external Slack transport is mocked; no production Slack traffic.
export default function csvImportAlertClaimsTests(createDataAccess, resetData) {
  describe('CSV import alert durable claims', () => {
    let sandbox;
    let instances;
    let contexts;
    let postSlackMessage;
    const env = {
      SERENITY_CSV_IMPORT_ALERTS_ENABLED: 'true',
      SERENITY_CSV_IMPORT_ALERTS_SLACK_CHANNEL_ID: 'C-it',
      SLACK_BOT_TOKEN: 'it-token',
    };
    const enrichment = { orgId: ORG_1_ID, brandId: BRAND_1_ID, source: 'client' };
    const report = {
      kind: 'failed',
      path: 'sync',
      outcome: 'prepareFailed',
      operationId: '12345678-1234-1234-1234-123456789012',
    };

    before(() => resetData());
    beforeEach(async () => {
      sandbox = sinon.createSandbox();
      contexts = await Promise.all([createDataAccess(), createDataAccess()])
        .then((clients) => clients.map((dataAccess) => ({ dataAccess })));
      const { error } = await contexts[0].dataAccess.services.postgrestClient
        .from('idempotency_keys').delete().eq('endpoint', 'serenity-csv-import-alert');
      expect(error).to.equal(null);
      postSlackMessage = sandbox.stub().resolves({ ts: '171.1' });
      instances = await Promise.all([0, 1].map(() => esmock(
        '../../../../src/support/serenity/csv-import-alerts.js',
        { '../../../../src/utils/slack/base.js': { postSlackMessage } },
      )));
    });
    afterEach(() => sandbox.restore());

    const notify = (index, payload = report, tenant = enrichment) => instances[index]
      .reportCsvImport(payload, tenant, env, undefined, contexts[index]);

    it('posts once for concurrent same-key deliveries across independent clients', async () => {
      const results = await Promise.all([notify(0), notify(1)]);
      expect(results.sort()).to.deep.equal(['deduped', 'posted']);
      expect(postSlackMessage).to.have.been.calledOnce;
      expect(await notify(1)).to.equal('deduped');
    });

    it('allows pending then failed, and isolates organization and brand identities', async () => {
      expect(await notify(0, { ...report, kind: 'pending', outcome: 'publishPending' })).to.equal('posted');
      expect(await notify(1)).to.equal('posted');
      expect(await notify(1, report, { ...enrichment, orgId: ORG_2_ID })).to.equal('posted');
      expect(await notify(0, report, {
        ...enrichment, brandId: '22222222-2222-4222-8222-222222222222',
      })).to.equal('posted');
      expect(postSlackMessage.callCount).to.equal(4);
    });

    it('releases failed sends for immediate retry from another client', async () => {
      postSlackMessage.onFirstCall().rejects(new Error('Slack unavailable'));
      expect(await notify(0)).to.equal('post_failed');
      expect(await notify(1)).to.equal('posted');
      expect(await notify(0)).to.equal('deduped');
      expect(postSlackMessage.callCount).to.equal(2);
    });

    it('atomically replaces an expired claim even when cleanup has not removed its row', async () => {
      await notify(0);
      const client = contexts[0].dataAccess.services.postgrestClient;
      const { data: rows, error: readError } = await client.from('idempotency_keys')
        .select().eq('endpoint', 'serenity-csv-import-alert');
      expect(readError).to.equal(null);
      expect(rows).to.have.lengthOf(1);
      expect(Date.parse(rows[0].expires_at) - Date.now()).to.be.within(1700000, 1800000);
      const { error } = await client.from('idempotency_keys')
        .update({ expires_at: '2000-01-01T00:00:00.000Z' }).eq('id', rows[0].id);
      expect(error).to.equal(null);
      const results = await Promise.all([notify(0), notify(1)]);
      expect(results.filter((result) => result === 'deduped')).to.have.lengthOf(1);
      expect(postSlackMessage.callCount).to.equal(2);
      const { data: replacements, error: replacementError } = await client.from('idempotency_keys')
        .select().eq('endpoint', 'serenity-csv-import-alert');
      expect(replacementError).to.equal(null);
      expect(replacements).to.have.lengthOf(1);
      expect(replacements[0].id).not.to.equal(rows[0].id);
      expect(replacements[0]).to.include({
        status: 'completed', organization_id: ORG_1_ID, key: rows[0].key,
      });
      expect(replacements[0].response).to.deep.equal({ ts: '171.1' });
    });
  });
}
