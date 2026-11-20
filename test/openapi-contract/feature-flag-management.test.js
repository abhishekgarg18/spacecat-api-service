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
import { expect } from 'chai';
import YAML from 'yaml';
import DefinitionsController from '../../src/controllers/feature-flag-service/definitions.js';
import PrefixesController from '../../src/controllers/feature-flag-service/prefixes.js';
import GroupsController from '../../src/controllers/feature-flag-service/groups.js';
import InventoryController from '../../src/controllers/feature-flag-service/inventory.js';
import HistoryController from '../../src/controllers/feature-flag-service/history.js';
import createManagementRoutes from '../../src/feature-flag-service/routes/management.js';

const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
describe('management detached OpenAPI and route parity', () => {
  it('references precisely the 24 approved operations, all protected management paths', () => {
    const fragment = YAML.parse(read('../../docs/openapi/feature-flag-management.yaml'));
    const contract = YAML.parse(read('../../docs/openapi/feature-flag-service.yaml'));
    // Factories are passive; missing trusted inputs fail closed only on invocation.
    const routes = createManagementRoutes({
      definitions: DefinitionsController({}),
      prefixes: PrefixesController({}),
      groups: GroupsController({}),
      inventory: InventoryController({}),
      history: HistoryController({}),
    });
    const operations = [];
    for (const { $ref } of Object.values(fragment)) {
      expect($ref).match(/^\.\/feature-flag-service\.yaml#\/paths\//);
      const path = $ref.split('#/paths/')[1].replaceAll('~1', '/').replaceAll('~0', '~');
      const item = contract.paths[path];
      expect(item).an('object');
      for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
        if (item[method]) {
          expect(item[method]['x-authority']).equal('management');
          operations.push(`${method.toUpperCase()} ${path.replace(/\{([^}]+)\}/g, ':$1')}`);
        }
      }
    }
    expect(operations).length(24);
    expect(operations.sort()).deep.equal(Object.keys(routes).sort());
    expect(operations).include('GET /feature-flags/flag/:name/history');
    expect(operations).include('GET /feature-flags/id/:flagId/history');
    expect(operations).not.include('GET /feature-flags/:name/history');
    expect(read('../../docs/openapi/api.yaml')).not.include('feature-flag-management.yaml');
    expect(read('../../src/routes/index.js')).not.include('routes/management.js');
    expect(read('../../src/index.js')).not.include('routes/management.js');
  });
  it('specifies immutable-ID and current-name history without new selectors or DTOs', () => {
    const { paths } = YAML.parse(read('../../docs/openapi/feature-flag-service.yaml'));
    const id = paths['/feature-flags/id/{flagId}/history'];
    const name = paths['/feature-flags/flag/{name}/history'];
    expect(id.parameters).deep.equal([{
      name: 'flagId',
      in: 'path',
      required: true,
      schema: { $ref: '../feature-flag-service/contracts/v1/schemas.json#/$defs/Id' },
    }]);
    expect(id.get.operationId).equal('listFlagIdHistoryV1');
    expect(id.get.description).include('deleted');
    expect(name.get.description).include('current generation');
    expect(id.get.parameters).deep.equal(name.get.parameters);
    expect(id.get.parameters.map((p) => p.name)).deep.equal(['limit', 'cursor', 'actor', 'changedSince']);
    expect(id.get.responses['200']).deep.equal(name.get.responses['200']);
    [id, name].forEach((item) => {
      expect(item.get.responses['200'].content['application/json'].schema).deep.equal({
        $ref: '../feature-flag-service/contracts/v1/schemas.json#/$defs/HistoryPage',
      });
    });
  });
});
