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
import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import createEvaluationRoutes from '../../../src/feature-flag-service/routes/evaluation.js';

describe('detached evaluation route fragment', () => {
  it('exports exactly two POST handlers without activating central routes', () => {
    const controller = { evaluate: async () => {}, preview: async () => {} };
    const routes = createEvaluationRoutes(controller);
    expect(routes).to.deep.equal({
      'POST /feature-flags/evaluate': controller.evaluate,
      'POST /feature-flags/preview': controller.preview,
    });
    expect(Object.isFrozen(routes)).to.equal(true);
  });
  it('keeps detached OpenAPI path items identical to the frozen wire operations', () => {
    const read = (file) => YAML.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
    const fragment = read('../../../docs/openapi/feature-flag-evaluation-api.yaml');
    const original = read('../../../docs/openapi/feature-flag-service.yaml');
    expect(Object.keys(fragment)).to.deep.equal(['evaluate', 'preview']);
    for (const operation of Object.keys(fragment)) {
      const rewritten = JSON.parse(JSON.stringify(fragment[operation])
        .replaceAll('./feature-flag-service.yaml#', '#'));
      expect(rewritten).to.deep.equal(original.paths[`/feature-flags/${operation}`]);
    }
  });
});
