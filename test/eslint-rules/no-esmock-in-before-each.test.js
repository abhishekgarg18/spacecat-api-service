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

import { RuleTester } from 'eslint';
import rule from './no-esmock-in-before-each.js';

const ruleTester = new RuleTester({
  languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
});

ruleTester.run('no-esmock-in-before-each', rule, {
  valid: [
    "import esmock from 'esmock'; before(async () => esmock('./module.js'));",
    "import esmock from 'esmock'; it('loads once', async () => esmock('./module.js'));",
    "import esmock from 'esmock'; const setup = () => esmock('./not-a-hook.js'); function suite() { const setup = () => {}; beforeEach(setup); } suite();",
    "import esmock from 'esmock'; const beforeEach = (callback) => callback; beforeEach(() => esmock('./not-mocha.js'));",
    "import esmock from 'esmock'; beforeEach(() => esmock.purge('./module.js'));",
    {
      filename: 'test/approved.test.js',
      code: "import esmock from 'esmock'; beforeEach(async () => esmock('./stateful.js'));",
      options: [{
        freshModuleAllowlist: [{
          file: 'test/approved.test.js',
          target: './stateful.js',
          count: 1,
          reason: 'The module owns the cache under test.',
        }],
      }],
    },
    {
      filename: 'test/legacy.test.js',
      code: "import mockModule from 'esmock'; beforeEach(async () => mockModule('./legacy.js'));",
      options: [{
        legacyBaseline: [{ file: 'test/legacy.test.js', target: './legacy.js', count: 1 }],
      }],
    },
  ],
  invalid: [
    {
      code: "import esmock from 'esmock'; beforeEach(async () => esmock('./slow.js'));",
      errors: [{ messageId: 'unexpected', data: { target: './slow.js' } }],
    },
    {
      code: "import mockModule from 'esmock'; beforeEach('setup', async () => mockModule('./slow.js'));",
      errors: [{ messageId: 'unexpected', data: { target: './slow.js' } }],
    },
    {
      code: "import esmock from 'esmock'; async function setup() { await esmock('./slow.js'); } beforeEach(setup);",
      errors: [{ messageId: 'unexpected', data: { target: './slow.js' } }],
    },
    {
      code: "import esmock from 'esmock'; const load = () => esmock('./slow.js'); beforeEach(async () => load());",
      errors: [{ messageId: 'unexpected', data: { target: './slow.js' } }],
    },
    {
      code: "import esmock from 'esmock'; const setup = () => {}; function suite() { const setup = () => esmock('./slow.js'); beforeEach(setup); } suite();",
      errors: [{ messageId: 'unexpected', data: { target: './slow.js' } }],
    },
    {
      code: "import * as mocks from 'esmock'; beforeEach(async () => mocks.default('./slow.js'));",
      errors: [{ messageId: 'unexpected', data: { target: './slow.js' } }],
    },
    {
      code: "import * as mocks from 'esmock'; beforeEach(async () => mocks['default']('./slow.js'));",
      errors: [{ messageId: 'unexpected', data: { target: './slow.js' } }],
    },
    {
      code: "import { default as mockModule } from 'esmock'; beforeEach(async () => mockModule('./slow.js'));",
      errors: [{ messageId: 'unexpected', data: { target: './slow.js' } }],
    },
    {
      code: "import esmock from 'esmock'; const each = beforeEach; each(async () => esmock('./slow.js'));",
      errors: [{ messageId: 'unexpected', data: { target: './slow.js' } }],
    },
    {
      languageOptions: { globals: { beforeEach: false } },
      code: "import esmock from 'esmock'; const each = beforeEach; each(async () => esmock('./slow.js'));",
      errors: [{ messageId: 'unexpected', data: { target: './slow.js' } }],
    },
    {
      code: "import esmock from 'esmock'; const loaders = { esmock }; beforeEach(async () => loaders.esmock('./slow.js'));",
      errors: [{ messageId: 'unexpected', data: { target: './slow.js' } }],
    },
    {
      code: "import esmock from 'esmock'; beforeEach(async () => esmock.p('./slow.js'));",
      errors: [{ messageId: 'unexpected', data: { target: './slow.js' } }],
    },
    {
      code: "import esmock from 'esmock'; beforeEach(async () => esmock.strict('./slow.js'));",
      errors: [{ messageId: 'unexpected', data: { target: './slow.js' } }],
    },
    {
      code: "import esmock from 'esmock'; beforeEach(async () => esmock.strictest('./slow.js'));",
      errors: [{ messageId: 'unexpected', data: { target: './slow.js' } }],
    },
    {
      code: "import * as mocks from 'esmock'; beforeEach(async () => mocks.default.partial('./slow.js'));",
      errors: [{ messageId: 'unexpected', data: { target: './slow.js' } }],
    },
    {
      code: "beforeEach(async () => (await import('esmock')).default('./slow.js'));",
      errors: [{ messageId: 'unexpected', data: { target: './slow.js' } }],
    },
    {
      code: "beforeEach(async () => { const mocks = await import('esmock'); await mocks.default('./slow.js'); });",
      errors: [{ messageId: 'unexpected', data: { target: './slow.js' } }],
    },
    {
      code: "beforeEach(async () => { const { default: esmock } = await import('esmock'); await esmock('./slow.js'); });",
      errors: [{ messageId: 'unexpected', data: { target: './slow.js' } }],
    },
    {
      filename: 'test/approved.test.js',
      code: "import esmock from 'esmock'; beforeEach(async () => { await esmock('./stateful.js'); await esmock('./stateful.js'); });",
      options: [{
        freshModuleAllowlist: [{
          file: 'test/approved.test.js',
          target: './stateful.js',
          count: 1,
          reason: 'The module owns the cache under test.',
        }],
      }],
      errors: [{ messageId: 'unexpected', data: { target: './stateful.js' } }],
    },
    {
      filename: 'test/legacy.test.js',
      code: "import esmock from 'esmock'; beforeEach(() => {});",
      options: [{
        legacyBaseline: [{ file: 'test/legacy.test.js', target: './removed.js', count: 1 }],
      }],
      errors: [{ messageId: 'stale' }],
    },
  ],
});
