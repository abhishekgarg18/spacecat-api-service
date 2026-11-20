/*
 * Copyright 2025 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

/**
 * Mocha Root Hook Plugin for the PostgreSQL (v3) integration tests.
 *
 * Usage:
 *   npx mocha --require test/it/postgres/harness.js test/it/postgres/*.test.js
 *
 * Starts Docker Compose (Postgres + PostgREST) and the dev server once
 * before all test files, and tears both down after all test files complete.
 */

import { initAuth, createAllTokens } from '../shared/auth.js';
import { buildEnv } from '../env.js';
import { startServer, stopServer } from '../server.js';
import { createHttpClient } from '../shared/http-client.js';
import { startContainers, stopContainers } from './setup.js';
import { closeClearSession } from './seed.js';
import { createFileTimer, relativeSpec, writeFileTimings } from './file-timings.js';

/** Shared state populated during beforeAll, consumed by test files. */
export const ctx = {};

// Opt-in per-file wall-clock times (set by the shard launcher, shards.mjs).
const FILE_TIMINGS = process.env.IT_FILE_TIMINGS_FILE;
const fileTimer = FILE_TIMINGS ? createFileTimer() : null;

// Extended timeout for the harness hooks: docker compose pull + container startup
// + dbmate migrations + PostgREST readiness can routinely exceed mocha's default
// 2s hook timeout (and the prior 30s ceiling that caused IT failures on heavier
// data-service image versions). 180s gives enough headroom on cold CI runs without
// masking real bugs.
const HARNESS_HOOK_TIMEOUT_MS = 180_000;

export const mochaHooks = {
  async beforeAll() {
    this.timeout(HARNESS_HOOK_TIMEOUT_MS);

    const { publicKeyB64 } = await initAuth();
    const tokens = await createAllTokens();

    await startContainers();

    const env = buildEnv(publicKeyB64);
    const baseUrl = await startServer(env);

    ctx.httpClient = createHttpClient(baseUrl, tokens);
    ctx.baseUrl = baseUrl;
    ctx.tokens = tokens;
    fileTimer?.begin();
  },

  async afterAll() {
    this.timeout(HARNESS_HOOK_TIMEOUT_MS);
    if (fileTimer) {
      fileTimer.finish();
      writeFileTimings(FILE_TIMINGS, fileTimer);
    }
    await stopServer();
    closeClearSession();
    await stopContainers();
  },

  ...(fileTimer && {
    beforeEach() {
      fileTimer.testStarted(relativeSpec(this.currentTest?.file));
    },
    afterEach() {
      fileTimer.testEnded(relativeSpec(this.currentTest?.file));
    },
  }),
};
