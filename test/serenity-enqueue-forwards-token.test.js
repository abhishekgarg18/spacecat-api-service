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
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const srcRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

/*
 * `createAndEnqueueJob` mints a promise token from the request's `Authorization` unless it is
 * handed one. A SpaceCat JWT bearer cannot be minted from, so a call site that never passes
 * `promiseToken` 401s at IMS in production (LLMO-8443 hotfix; same class as #3214). This sweep
 * fails when a call site stops naming `promiseToken` at all. It is a floor, not a proof: it
 * cannot tell whether a caller further up supplies a value, so the controller-level tests that
 * assert the forwarded token remain the load-bearing ones.
 */
function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return sourceFiles(full);
    }
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

// The text of the balanced `{ ... }` literal that opens the call's second argument.
function secondArgument(text, callIndex) {
  const open = text.indexOf('{', callIndex);
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '{') {
      depth += 1;
    } else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        return text.slice(open, i + 1);
      }
    }
  }
  return '';
}

describe('createAndEnqueueJob call sites', () => {
  const callSites = sourceFiles(srcRoot).flatMap((file) => {
    const text = fs.readFileSync(file, 'utf8');
    return [...text.matchAll(/\bcreateAndEnqueueJob\(\s*\w+,\s*(?=\{)/g)].map((match) => ({
      where: `${path.relative(srcRoot, file)}:${text.slice(0, match.index).split('\n').length}`,
      argument: secondArgument(text, match.index),
    }));
  });

  it('finds the call sites (guards the sweep itself against matching nothing)', () => {
    expect(callSites.length).to.be.greaterThan(5);
  });

  it('every call site names promiseToken, so none relies solely on minting from the request', () => {
    const missing = callSites.filter(({ argument }) => !/\bpromiseToken\b/.test(argument))
      .map(({ where }) => where);
    expect(missing, `call sites that never pass promiseToken: ${missing.join(', ')}`)
      .to.deep.equal([]);
  });
});
