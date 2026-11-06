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

/**
 * Raised by the Prompt Rankings per-model fan-out (LLMO-9185) when at least one model's
 * PROMPTS_BY_TOPIC call failed. The request fails closed: no partial rows are returned.
 * `failures` keeps each failed model with its original error, for the typed client mapping and
 * the structured upstream log line; `skippedModels` lists the models never requested because
 * another model had already failed.
 */
export class PromptRankingsModelsError extends Error {
  /**
   * @param {Array<{ model: string, error: unknown }>} failures - non-empty, in model order.
   * @param {string[]} skippedModels - models not requested after the first failure.
   */
  constructor(failures, skippedModels) {
    super(`Prompt rankings failed for models: ${failures.map(({ model }) => model).join(', ')}`);
    this.name = 'PromptRankingsModelsError';
    this.failures = failures;
    this.skippedModels = skippedModels;
  }
}
