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
// eslint-disable-next-line import/no-unresolved -- export-map subpath; resolves at runtime
import { builtinRules } from 'eslint/use-at-your-own-risk';

import { SOURCE_RESTRICTED_SYNTAX } from '../../eslint.config.js';

// LLMO-8854: pins the `no-restricted-syntax` selectors the source config adds, so a
// selector typo cannot silently turn a guard off.
const [, ...options] = SOURCE_RESTRICTED_SYNTAX;

const ruleTester = new RuleTester({
  languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
});

ruleTester.run('no-restricted-syntax (source)', builtinRules.get('no-restricted-syntax'), {
  valid: [
    { code: 'performLlmoOnboarding({ baseURL, authorization }, context);', options },
    { code: "publicFetch(url, { redirect: 'follow' });", options },
    { code: "fetch(url, { redirect: 'manual' });", options },
  ],
  invalid: [
    { code: 'performLlmoOnboarding(params, context);', options, errors: 1 },
    { code: 'performLlmoOnboarding({ baseURL }, context);', options, errors: 1 },
    { code: "fetch(url, { redirect: 'follow' });", options, errors: 1 },
    { code: "const init = { redirect: 'follow' };", options, errors: 1 },
    { code: 'for (const key in object) {}', options, errors: 1 },
  ],
});
