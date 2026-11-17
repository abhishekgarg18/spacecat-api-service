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

import { requiresCompleteProjectRows } from '../mapping-rows.js';
import { computeWriteDeadline } from '../intent-classification.js';
import { createWriterDataAccess } from '../../data-access.js';
import { createSerenityTransport } from '../rest-transport.js';
import { assertChainedJobStillApplies } from './chained-job-guard.js';
import { ACTIVATE_MARKETS_JOB_TYPE } from '../job-types.js';
import { runActivateMarkets } from './activate-markets-orchestration.js';
import {
  assertChainedMarketMetadata,
  buildChainedMarketDeps,
  buildChainedMarketInputs,
  createTokenHandoff,
  runChainedMarketJob,
} from './chained-market-job-support.js';

/**
 * Job type dispatched to {@link activateMarketsJobHandler} by the runner
 * (`src/serenity-prompt-classification/index.js`). The second phase of the async
 * `/serenity/activate` flow — enqueued by `provision-workspace-job.js` as its `chainedJobType`
 * once the sub-workspace it depends on is confirmed `ready`, never enqueued by an HTTP
 * controller.
 */
export { ACTIVATE_MARKETS_JOB_TYPE };

/**
 * Runs the activate market batch (`runActivateMarkets`) against an ALREADY-READY workspace.
 *
 * `imsOrgId` is deliberately not supplied here: the orchestration resolves it from the
 * Organization record (falling back to the SpaceCat org id), exactly as the synchronous
 * endpoint does. The SpaceCat `orgId` in job metadata is NOT an IMS org id.
 *
 * @param {object} context - worker context (`dataAccess`, `env`, `log`, `sqs`).
 * @param {object} job - the current `AsyncJob`. `job.getMetadata()` carries
 *   `{ brandId, workspaceId, parentWorkspaceId, orgId, requestBody, callerId?, promiseToken? }`.
 * @param {string} accessToken - already-exchanged Semrush access token.
 * @returns {Promise<object>} the `{ status, body }` pair the synchronous endpoint would have
 *   returned, stored verbatim as the job's result. `tokenHandedOff` is set when a newly
 *   enqueued generation job now owns this job's promise token (the runner strips it).
 */
export async function activateMarketsJobHandler(context, job, accessToken) {
  const metadata = job.getMetadata() ?? {};
  assertChainedMarketMetadata(metadata, 'activate-markets-job');
  const writerContext = {
    ...context, dataAccess: createWriterDataAccess(context, context.log),
  };
  const { dataAccess, env, log } = writerContext;
  const { brandId, workspaceId, callerId } = metadata;

  // See chained-job-guard.js: the pre-resolved workspace bypasses the orchestration's own read.
  const stillApplies = await assertChainedJobStillApplies({
    brandId,
    workspaceId,
    organizationId: metadata.orgId,
    postgrestClient: dataAccess?.services?.postgrestClient,
    log,
    jobName: 'activate-markets-job',
    job,
  });
  if (!stillApplies.ok) {
    return { status: 207, body: { brandId, status: 'superseded', markets: [] } };
  }

  const transport = createSerenityTransport({ env, imsToken: accessToken });
  const { ctx, auth: chainedAuth } = buildChainedMarketInputs(writerContext, metadata);
  // WP 1 P1b: project rows are refused when incomplete only for an org with serenity_v2. The
  // runner stamps the flag on the job when it enqueues it (a fail-closed read); a job without
  // that stamp reads it here, where an unreadable flag counts as off (warned, never refused).
  const auth = {
    ...chainedAuth,
    serenityV2: typeof metadata.serenityV2 === 'boolean'
      ? metadata.serenityV2
      : await requiresCompleteProjectRows(writerContext, metadata.orgId, log),
  };
  const handoff = createTokenHandoff(metadata);
  const deps = buildChainedMarketDeps({
    workspaceId, callerId, enqueueGeneration: handoff.enqueue,
  });

  return runChainedMarketJob({
    // The worker never opts into 'enqueue', so a sentinel can only surface as a thrown error.
    run: async () => {
      const result = await runActivateMarkets({
        ctx,
        auth,
        transport,
        writeDeadline: computeWriteDeadline(),
        log,
        deps,
        postgrestClient: dataAccess.services.postgrestClient,
      });
      return /** @type {{ status: number, body: any }} */ (result);
    },
    handoff,
    brandId,
    log,
    jobName: 'activate-markets-job',
  });
}
