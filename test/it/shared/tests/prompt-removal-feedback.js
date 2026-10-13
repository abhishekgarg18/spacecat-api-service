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
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { ORG_1_ID, BRAND_1_ID, SITE_1_ID } from '../seed-ids.js';

const BUCKET = 'spacecat-it-test';
const MINIO_PORT = process.env.IT_MINIO_PORT || '9100';
const RECORD_PREFIX = 'product_feedback/prompt_library/postgres/';

function s3() {
  return new S3Client({
    region: 'us-east-1',
    endpoint: `http://localhost:${MINIO_PORT}`,
    forcePathStyle: true,
    credentials: {
      accessKeyId: 'minioadmin',
      secretAccessKey: 'minioadmin',
    },
  });
}

// Every stored removal record (and its idempotency marker key) that lists the prompt.
async function recordsFor(promptId) {
  const listed = await s3().send(new ListObjectsV2Command({
    Bucket: BUCKET, Prefix: RECORD_PREFIX,
  }));
  const records = await Promise.all((listed.Contents ?? []).map(async ({ Key }) => {
    const object = await s3().send(new GetObjectCommand({ Bucket: BUCKET, Key }));
    return { key: Key, record: JSON.parse(await object.Body.transformToString()) };
  }));
  return records.filter(({ record }) => record.prompts?.some((p) => p.promptId === promptId));
}

/**
 * Integration tests for the optional removal feedback (`reason` / `note`) on the
 * Postgres bulk prompt delete, through the full middleware stack.
 *
 * The feedback is written best-effort to the ABV learning-data bucket, which
 * this environment points at MinIO: the tests read the stored record back, and
 * check that a repeated delete adds no second record.
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 */
export default function promptRemovalFeedbackTests(getHttpClient, resetData) {
  describe('Prompt removal feedback (reason / note on bulk delete)', () => {
    const promptsUrl = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/prompts`;

    const storedKeys = [];

    beforeEach(() => resetData());
    after(async () => {
      await Promise.all(storedKeys.map((Key) => s3()
        .send(new DeleteObjectCommand({ Bucket: BUCKET, Key })).catch(() => {})));
    });

    const expectOneRecord = async (promptId) => {
      const found = await recordsFor(promptId);
      // Collect keys before asserting, so a failing test still cleans up.
      found.forEach(({ key, record }) => storedKeys.push(
        key,
        `product_feedback/prompt_library/idempotency/${record.id}.json`,
      ));
      expect(found).to.have.lengthOf(1);
      return found[0].record;
    };

    const createPrompts = async (texts) => {
      const http = getHttpClient();
      const res = await http.admin.post(promptsUrl, texts.map((prompt) => ({ prompt, regions: ['us'] })));
      expect(res.status).to.equal(201);
      const list = await http.admin.get(promptsUrl);
      expect(list.status).to.equal(200);
      return texts.map((text) => list.body.items.find((p) => p.prompt === text).id);
    };

    const liveIds = async () => {
      const list = await getHttpClient().admin.get(promptsUrl);
      expect(list.status).to.equal(200);
      return list.body.items.map((p) => p.id);
    };

    it('deletes prompts when a reason and note are sent', async () => {
      const [keep, remove] = await createPrompts(['Prompt to keep', 'Prompt to remove']);

      const res = await getHttpClient().admin.post(`${promptsUrl}/delete`, {
        promptIds: [remove],
        reason: 'off_focus',
        note: 'Not part of our strategy this quarter',
      });

      expect(res.status).to.equal(200);
      expect(res.body.metadata).to.include({ total: 1, success: 1, failure: 0 });
      const remaining = await liveIds();
      expect(remaining).to.include(keep);
      expect(remaining).to.not.include(remove);

      const record = await expectOneRecord(remove);
      expect(record).to.include({
        recordType: 'product_feedback',
        surface: 'prompt_library',
        feedbackScope: 'prompt_removal',
        store: 'postgres',
        reason: 'OFF_FOCUS',
        note: 'Not part of our strategy this quarter',
        organizationId: ORG_1_ID,
        siteId: SITE_1_ID,
        brandId: BRAND_1_ID,
      });
      // The removed prompt's text is recovered from the live row pre-delete.
      expect(record.prompts).to.deep.equal([{ promptId: remove, text: 'Prompt to remove' }]);
      expect(record.abv_id).to.match(/^abv_[a-f0-9]{12}$/);
    });

    it('still deletes when the reason is unknown or the note is very long', async () => {
      const [remove] = await createPrompts(['Prompt with odd feedback']);

      const res = await getHttpClient().admin.post(`${promptsUrl}/delete`, {
        promptIds: [remove],
        reason: 'not_a_reason',
        note: 'x'.repeat(5000),
      });

      expect(res.status).to.equal(200);
      expect(res.body.metadata).to.include({ success: 1 });
      expect(await liveIds()).to.not.include(remove);

      const record = await expectOneRecord(remove);
      expect(record).to.not.have.property('reason');
      expect(record.note).to.have.lengthOf(500);
    });

    it('accepts a repeated delete with a reason (the delete stays idempotent)', async () => {
      const [remove] = await createPrompts(['Prompt deleted twice']);
      const body = { promptIds: [remove, remove], reason: 'redundant' };

      const first = await getHttpClient().admin.post(`${promptsUrl}/delete`, body);
      const second = await getHttpClient().admin.post(`${promptsUrl}/delete`, body);

      expect(first.status).to.equal(200);
      expect(second.status).to.equal(200);
      expect(second.body.metadata.failure).to.equal(0);
      expect(await liveIds()).to.not.include(remove);

      // Recorded once: the duplicate id is deduped and the second delete removed nothing.
      const record = await expectOneRecord(remove);
      expect(record.prompts).to.deep.equal([{ promptId: remove, text: 'Prompt deleted twice' }]);
    });

    it('deletes without feedback fields exactly as before', async () => {
      const [remove] = await createPrompts(['Prompt deleted without feedback']);

      const res = await getHttpClient().admin.post(`${promptsUrl}/delete`, { promptIds: [remove] });

      expect(res.status).to.equal(200);
      expect(res.body.metadata).to.include({ success: 1 });
      expect(await recordsFor(remove)).to.have.lengthOf(0);
    });
  });
}
