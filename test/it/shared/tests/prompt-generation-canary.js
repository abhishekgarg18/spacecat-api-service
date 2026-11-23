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

import { randomUUID } from 'node:crypto';
import { expect } from 'chai';
import {
  ORG_1_ID,
  BRAND_1_ID,
  PROMPT_GENERATION_CANARY_BRAND_ID,
} from '../seed-ids.js';

const PLG_FLAG_PATH = `/organizations/${ORG_1_ID}/feature-flags/llmo/mystique_onboarding_plg_data_source_enabled`;

/**
 * Integration tests for the prompt generation brand canary.
 *
 * test/it/env.js leaves PROMPT_GENERATION_RECONCILIATION_ENABLED unset and lists only
 * PROMPT_GENERATION_CANARY_BRAND_ID in PROMPT_GENERATION_RECONCILIATION_BRAND_ALLOWLIST.
 * The fixture gives the canary brand and the unlisted BRAND_1 one `base_url` and one
 * `base_url_mystique` prompt each.
 *
 * Validates:
 * 1. Generation writes: unlisted brand 503; allowlisted brand applied; capability still
 *    required.
 * 2. Prompt listing: only the allowlisted brand honours its own brand-UUID
 *    onboarding_plg flag row; the unlisted brand keeps the site-keyed resolution.
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 * @param {() => Promise<void>} seedFixture - Seeds the canary brand and its prompts
 */
export default function promptGenerationCanaryTests(getHttpClient, resetData, seedFixture) {
  describe('Prompt generation brand canary', () => {
    before(async () => {
      await resetData();
      await seedFixture();
    });

    const promptsPath = (brandId, query = '') => `/v2/orgs/${ORG_1_ID}/brands/${brandId}/prompts${query}`;
    const envelope = () => ({
      prompts: [{ prompt: 'Canary generated prompt', regions: ['us'], origin: 'ai' }],
      generationId: randomUUID(),
      generationStartedAt: new Date(Date.now() - 60_000).toISOString(),
      source: 'gsc',
      reconcile: true,
    });
    const listedSources = async (brandId) => {
      const res = await getHttpClient().admin.get(promptsPath(brandId));
      expect(res.status).to.equal(200);
      return res.body.items.map((prompt) => prompt.source).sort();
    };

    describe('generation writes', () => {
      it('rejects an unlisted brand with 503', async () => {
        const res = await getHttpClient().admin.post(promptsPath(BRAND_1_ID), envelope());
        expect(res.status).to.equal(503);
        expect(res.body.message).to.equal('Prompt generation writes are temporarily disabled');
      });

      it('does not grant promptGeneration:write to a consumer without it', async () => {
        const res = await getHttpClient().s2sSentimentRead.post(
          promptsPath(PROMPT_GENERATION_CANARY_BRAND_ID),
          envelope(),
        );
        expect(res.status).to.equal(403);
        expect(res.body.message).to.equal('Prompt generation capability required');
      });

      it('applies a generation write for the allowlisted brand', async () => {
        const http = getHttpClient();
        const res = await http.admin.post(
          promptsPath(PROMPT_GENERATION_CANARY_BRAND_ID),
          envelope(),
        );
        expect(res.status).to.equal(201);
        expect(res.body.reconciliation).to.include({ staleGeneration: false, refused: false });

        const gsc = await http.admin.get(promptsPath(PROMPT_GENERATION_CANARY_BRAND_ID, '?source=gsc'));
        expect(gsc.status).to.equal(200);
        expect(gsc.body.items.map((prompt) => prompt.prompt)).to.deep.equal(['Canary generated prompt']);
      });
    });

    describe('onboarding_plg source on prompt listing', () => {
      it('shows only DRS base_url prompts before any brand-UUID flag row exists', async () => {
        const canary = await listedSources(PROMPT_GENERATION_CANARY_BRAND_ID);
        expect(canary).to.include('base-url');
        expect(canary).to.not.include('base-url-mystique');

        const unlisted = await listedSources(BRAND_1_ID);
        expect(unlisted).to.include('base-url');
        expect(unlisted).to.not.include('base-url-mystique');
      });

      it('switches only the allowlisted brand to Mystique via its own brand-UUID row', async () => {
        const http = getHttpClient();
        for (const brandId of [PROMPT_GENERATION_CANARY_BRAND_ID, BRAND_1_ID]) {
          // eslint-disable-next-line no-await-in-loop
          const res = await http.admin.put(`${PLG_FLAG_PATH}?brandId=${brandId}`, { value: true });
          expect(res.status).to.equal(200);
        }

        const canary = await listedSources(PROMPT_GENERATION_CANARY_BRAND_ID);
        expect(canary).to.include('base-url-mystique');
        expect(canary).to.not.include('base-url');

        const unlisted = await listedSources(BRAND_1_ID);
        expect(unlisted).to.include('base-url');
        expect(unlisted).to.not.include('base-url-mystique');
      });

      it('returns the allowlisted brand to DRS when its brand-UUID row is false', async () => {
        const http = getHttpClient();
        const flagPath = `${PLG_FLAG_PATH}?brandId=${PROMPT_GENERATION_CANARY_BRAND_ID}`;
        const enabled = await http.admin.put(flagPath, { value: true });
        expect(enabled.status).to.equal(200);

        const before = await listedSources(PROMPT_GENERATION_CANARY_BRAND_ID);
        expect(before).to.include('base-url-mystique');
        expect(before).to.not.include('base-url');

        const res = await http.admin.delete(flagPath);
        expect(res.status).to.equal(200);

        const canary = await listedSources(PROMPT_GENERATION_CANARY_BRAND_ID);
        expect(canary).to.include('base-url');
        expect(canary).to.not.include('base-url-mystique');
      });
    });
  });
}
