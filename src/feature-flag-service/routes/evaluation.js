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
/** @typedef {typeof import('../../controllers/feature-flag-service/evaluation.js')} Controllers */
/** Detached only: LLMO-9647 owns registration/auth middleware/edge cache wiring.
 * @param {ReturnType<Controllers['default']>} controller
 */
export default function createEvaluationRoutes(controller) {
  return Object.freeze({
    'POST /feature-flags/evaluate': controller.evaluate,
    'POST /feature-flags/preview': controller.preview,
  });
}
