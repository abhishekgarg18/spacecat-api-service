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
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import YAML from 'yaml';
import { expect } from 'chai';
import createTargetRoutes from '../../../src/feature-flag-service/routes/targets.js';

describe('detached target route fragment', () => {
  it('contains exactly the nine canonical segmented operations with role-independent handlers', () => {
    const controller = Object.fromEntries([
      'readChoice', 'writeChoice', 'setManaged', 'resetManaged', 'inspectScopes',
    ].map((key) => [key, () => key]));
    const routes = createTargetRoutes(controller);
    const organization = '/feature-flags/flag/:name/assignments/organizations/:organizationId';
    const brand = `${organization}/brands/:brandId`;
    const expected = {};
    for (const path of [organization, brand]) {
      Object.assign(expected, {
        [`GET ${path}`]: controller.readChoice,
        [`PATCH ${path}`]: controller.writeChoice,
        [`PUT ${path}`]: controller.setManaged,
        [`DELETE ${path}`]: controller.resetManaged,
      });
    }
    expected['GET /feature-flags/flag/:name/scopes'] = controller.inspectScopes;
    expect(routes).to.deep.equal(expected);
    expect(Object.keys(routes)).to.have.length(9);
    expect(Object.keys(routes).every((key) => key.includes('/feature-flags/flag/:name/')))
      .to.equal(true);
  });
});
const documentPaths = {
  'organization-target': '/feature-flags/flag/{name}/assignments/organizations/{organizationId}',
  'brand-target': '/feature-flags/flag/{name}/assignments/organizations/{organizationId}/brands/{brandId}',
  'exact-scopes': '/feature-flags/flag/{name}/scopes',
};
function readDocument(name) {
  return YAML.parse(readFileSync(new URL(`../../../docs/openapi/${name}`, import.meta.url), 'utf8'));
}
function contractShape(value) {
  if (Array.isArray(value)) {
    return value.map(contractShape);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !['description', 'examples', 'security'].includes(key))
      .map(([key, child]) => [key, key === '$ref'
        ? child.replace('./feature-flag-service.yaml#', '#') : contractShape(child)]));
  }
  return value;
}
describe('unwired target OpenAPI fragment', () => {
  it('pins exactly its nine operation contracts to frozen v1 and explicit supported session auth', () => {
    const source = readDocument('feature-flag-service.yaml');
    const fragment = readDocument('feature-flag-target-values-api.yaml');
    expect(Object.keys(fragment)).to.deep.equal(Object.keys(documentPaths));
    let count = 0;
    for (const [key, path] of Object.entries(documentPaths)) {
      expect(contractShape(fragment[key])).to.deep.equal(contractShape(source.paths[path]));
      for (const [method, operation] of Object.entries(fragment[key])) {
        if (['get', 'put', 'patch', 'delete'].includes(method)) {
          expect(operation.security).to.deep.equal([{ session_token: [] }]);
          expect(operation.operationId).to.equal(source.paths[path][method].operationId);
          count += 1;
        }
      }
    }
    expect(count).to.equal(9);
  });
  it('validates saved-true/effective-false and no-op/unavailable examples without public private-ACK fields', () => {
    const fragment = readDocument('feature-flag-target-values-api.yaml');
    const schemas = JSON.parse(readFileSync(new URL('../../../docs/feature-flag-service/contracts/v1/schemas.json', import.meta.url), 'utf8'));
    const ajv = new Ajv2020({
      allErrors: true,
      strict: true,
      strictTypes: false,
      strictRequired: false,
      coerceTypes: false,
      strictNumbers: true,
    });
    addFormats(ajv);
    ajv.addSchema(schemas);
    const validate = ajv.getSchema(`${schemas.$id}#/$defs/ChoiceWriteResponse`);
    for (const key of ['organization-target', 'brand-target']) {
      const { examples } = fragment[key].patch.responses['200'].content['application/json'];
      expect(Object.keys(examples)).to.deep.equal([
        'savedTrueEffectiveFalse', 'noOpResetEffectiveUnavailable',
      ]);
      for (const example of Object.values(examples)) {
        expect(validate(example.value), JSON.stringify(validate.errors)).to.equal(true);
        expect(example.value).not.to.have.any.keys('savedChoiceChanged', 'evaluationSnapshot');
      }
      expect(examples.savedTrueEffectiveFalse.value.choice.value).to.equal(true);
      expect(examples.savedTrueEffectiveFalse.value.effective.value).to.equal(false);
      expect(examples.noOpResetEffectiveUnavailable.value.changed).to.equal(false);
      expect(examples.noOpResetEffectiveUnavailable.value.effective).to.deep.equal({
        status: 'error', code: 'EVALUATION_FAILED',
      });
    }
  });
});
