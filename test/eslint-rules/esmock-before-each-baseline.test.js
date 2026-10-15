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

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'chai';
import { Linter } from 'eslint';
import {
  ESMOCK_BEFORE_EACH_LEGACY_BASELINE,
  ESMOCK_FRESH_MODULE_ALLOWLIST,
} from './esmock-before-each-baseline.js';
import rule from './no-esmock-in-before-each.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const entries = [
  ...ESMOCK_BEFORE_EACH_LEGACY_BASELINE,
  ...ESMOCK_FRESH_MODULE_ALLOWLIST,
];
const files = [...new Set(entries.map(({ file }) => file))].sort();
const config = [{
  languageOptions: {
    ecmaVersion: 'latest',
    sourceType: 'module',
    globals: { beforeEach: false },
  },
  plugins: { local: { rules: { 'no-esmock-in-before-each': rule } } },
  rules: {
    'local/no-esmock-in-before-each': ['error', {
      legacyBaseline: ESMOCK_BEFORE_EACH_LEGACY_BASELINE,
      freshModuleAllowlist: ESMOCK_FRESH_MODULE_ALLOWLIST,
      rootDir: root,
    }],
  },
}];

// ESLint can only report a stale entry when it happens to lint the old path. This suite starts
// from the central inventory instead, so deleting or renaming a baseline file still fails.
describe('esmock beforeEach baseline integrity', () => {
  it('has one unambiguous entry per file and target', () => {
    const keys = entries.map(({ file, target }) => `${file}\0${target}`);
    expect(new Set(keys).size).to.equal(keys.length);
  });

  files.forEach((file) => {
    it(`matches exact targets and counts in ${file}`, () => {
      const absolute = path.resolve(root, file);
      expect(existsSync(absolute), `${file} must exist while it has a baseline entry`).to.equal(true);

      const linter = new Linter();
      // Flat-config ESLint warns on legacy eslint-env comments even though this focused
      // parse does not need them. Strip only those comments to keep normal test output quiet.
      const source = readFileSync(absolute, 'utf8')
        .replace(/\/\*\s*eslint-env\b[^*]*\*\//gu, '');
      const messages = linter.verify(
        source,
        config,
        { filename: absolute },
      ).filter(({ fatal, ruleId }) => fatal || ruleId === 'local/no-esmock-in-before-each');
      expect(
        messages.map(({ line, message }) => `${file}:${line} ${message}`),
        `update stale target/count entries for ${file}`,
      ).to.deep.equal([]);
    });
  });
});
