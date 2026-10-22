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

export const CLASSIFY_PROMPTS_JOB_TYPE = 'serenity-classify-prompts';

/**
 * Job type dispatched to `activateMarketsJobHandler` (`handlers/activate-markets-job.js`). It
 * lives in this leaf module so the activate orchestration can name it in its provisioning
 * sentinel without an import cycle through the handler that runs the orchestration.
 */
export const ACTIVATE_MARKETS_JOB_TYPE = 'serenity-activate-markets';
