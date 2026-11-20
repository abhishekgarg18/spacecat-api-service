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
describe('partial management detached OpenAPI and route parity', () => {
  it('references precisely the 22 approved operations, all protected management paths', () => {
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
    expect(operations).length(22);
    expect(operations.sort()).deep.equal(Object.keys(routes).sort());
    expect(operations.some((op) => op.includes('/flag/:name/history'))).false;
    expect(read('../../docs/openapi/api.yaml')).not.include('feature-flag-management.yaml');
    expect(read('../../src/routes/index.js')).not.include('routes/management.js');
    expect(read('../../src/index.js')).not.include('routes/management.js');
  });
});
