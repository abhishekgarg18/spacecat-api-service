/*
 * Copyright 2021 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { defineConfig, globalIgnores } from '@eslint/config-helpers'
import {recommended, source, test} from '@adobe/eslint-config-helix';
import noEsmockInBeforeEach from './test/eslint-rules/no-esmock-in-before-each.js';
import {
  ESMOCK_BEFORE_EACH_LEGACY_BASELINE,
  ESMOCK_FRESH_MODULE_ALLOWLIST,
} from './test/eslint-rules/esmock-before-each-baseline.js';

const ESMOCK_GUARD_SEVERITY = process.env.ESMOCK_GUARD_STRICT === 'true' ? 'error' : 'warn';

// A sinon fake created at module scope lands on sinon's default sandbox and
// outlives every test in the file. Any other spec calling `sinon.restore()`
// drops it from that sandbox's collection, after which `sinon.reset()` no
// longer clears it and call history accumulates across tests — a failure that
// surfaces in serial runs such as the current `npm test` command (issue 2932).
const FAKE_FACTORY = '/^(stub|spy|fake|mock|createStubInstance|useFakeTimers)$/';
// Both call shapes the repo uses: `sinon.stub()` and, via
// `import sinon, { stub } from 'sinon'`, a bare `stub()`.
const SINON_FAKE = `CallExpression[callee.object.name='sinon'][callee.property.name=${FAKE_FACTORY}]`;
const BARE_FAKE = `CallExpression[callee.type='Identifier'][callee.name=${FAKE_FACTORY}]`;
// `:not(:function *)` narrows these to fakes evaluated at module load. A fake
// built inside a factory function is created per call and is not the hazard,
// so it must not be flagged. This is a lexical test, not an execution-timing
// one, so it cannot see a fake built by a helper that is itself called at
// module load — build fakes in `beforeEach` and the distinction never arises.
//
// A fake declared directly in a `describe` body shares the hazard — mocha
// evaluates suite callbacks during collection, so it too is created once for
// the whole suite. That form is not covered here: it is long-established style
// in this suite (hundreds of call sites), so enforcing it is a migration of its
// own rather than something this rule can turn on. What is covered is the shape
// that actually broke, and the one a new file is most likely to reach for.
const SINON_SHARED_FAKE = `${SINON_FAKE}:not(:function *), ${BARE_FAKE}:not(:function *)`;
const SINON_SHARED_FAKE_MESSAGE = 'Create sinon fakes per test, inside beforeEach, on a '
  + 'sandbox from sinon.createSandbox() that afterEach restores. A fake created at module '
  + 'scope is shared by every test in the file.';

// LLMO-8854: tier and tenant policy is enforced by the shared onboarding service.
// Every call site passes the decision from authorizeLlmoOnboarding() as an
// `authorization` property of an inline params object, so a new entry point cannot
// skip it unnoticed. These selectors are a tripwire, not the control: they miss
// member calls, spreads and `{ authorization: undefined }`. The runtime check in
// performLlmoOnboarding(), which refuses to run without an allowed decision, is.
const ONBOARDING_CALL = "CallExpression[callee.name='performLlmoOnboarding']";
const ONBOARDING_AUTHZ_MESSAGE = 'Pass the decision from authorizeLlmoOnboarding() as an '
  + '`authorization` property of an inline params object (LLMO-8854). This is a tripwire; '
  + 'the runtime check in performLlmoOnboarding() is the control.';
// Exported so test/eslint-rules/source-restricted-syntax.test.js can pin the selectors.
export const SOURCE_RESTRICTED_SYNTAX = [
  'error',
  'ForInStatement',
  'LabeledStatement',
  'WithStatement',
  {
    selector: `${ONBOARDING_CALL}:not([arguments.0.type='ObjectExpression'])`,
    message: ONBOARDING_AUTHZ_MESSAGE,
  },
  {
    selector: `${ONBOARDING_CALL} > ObjectExpression:first-child:not(:has(> Property[key.name='authorization']))`,
    message: ONBOARDING_AUTHZ_MESSAGE,
  },
  {
    // Caller-influenced URLs must be fetched hop by hop under the outbound
    // destination policy, never followed blindly by the HTTP client: use publicFetch
    // (src/support/public-fetch.js), whose own `redirect: 'follow'` checks every hop.
    // Tripwire only: it matches the literal, not `fetch(url)` without options (which
    // follows by default), `follow: N` or `redirect: someVar`.
    selector: "Property[key.name='redirect'][value.value='follow']"
      + ":not(CallExpression[callee.name='publicFetch'] > ObjectExpression > Property)",
    message: "Don't use redirect: 'follow' with a plain fetch. Use publicFetch "
      + '(src/support/public-fetch.js), which checks every redirect hop against the outbound '
      + 'destination policy.',
  },
];

export default defineConfig([
  globalIgnores([
    '.vscode/*',
    '.idea/*',
    'coverage/*',
    'dist/*',
    'node_modules/*',
    'test/*/fixtures/*',
    'third-party/*'
  ]),
  {
    extends: [ recommended ],
    plugins: {
      import: recommended.plugins.import,
    },
    rules: {
      'no-unused-expressions': 'off',
      'import/no-unresolved': ['error', { ignore: ['@octokit/rest', 'exceljs', 'iso-3166'] }],
    },
  },
  {
    ...source,
    files: [...source.files],
    rules: {
      ...source.rules,
      'no-restricted-syntax': SOURCE_RESTRICTED_SYNTAX,
    },
  },
  {
    ...test,
    files: [...test.files],
    plugins: {
      ...test.plugins,
      local: {
        rules: {
          'no-esmock-in-before-each': noEsmockInBeforeEach,
        },
      },
    },
    rules: {
      'no-console': 'off',
      'func-names': 'off',
      'no-restricted-syntax': [
        'error',
        'ForInStatement',
        'LabeledStatement',
        'WithStatement',
        {
          selector: SINON_SHARED_FAKE,
          message: SINON_SHARED_FAKE_MESSAGE,
        },
      ],
      // Transitional rollout: normal lint warns so stale feature branches cannot make main
      // red. The PR merge-lint job sets ESMOCK_GUARD_STRICT=true. See follow-up issue #76.
      'local/no-esmock-in-before-each': [ESMOCK_GUARD_SEVERITY, {
        legacyBaseline: ESMOCK_BEFORE_EACH_LEGACY_BASELINE,
        freshModuleAllowlist: ESMOCK_FRESH_MODULE_ALLOWLIST,
        rootDir: import.meta.dirname,
      }],
    },
  },
]);
