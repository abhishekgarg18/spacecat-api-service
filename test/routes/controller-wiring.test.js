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

/*
 * `getRouteHandlers` takes its controllers POSITIONALLY, and there are more than forty of them.
 * Inserting one in the declaration but at a different offset in the call wires every controller
 * after that point to its neighbour, and nothing else catches it: the route unit tests pass their
 * own mocks in declaration order, so they agree with themselves, and a controller object that
 * answers to the wrong name simply yields `undefined` for the method a route asks for. The route
 * then fails at request time with "handler is not a function", which only an integration run that
 * boots the whole app reaches.
 *
 * So compare the two lists by name, statically. A rename is a two-line change; a reorder is a bug.
 */

import { readFileSync } from 'node:fs';
import { expect } from 'chai';

function source(path) {
  return readFileSync(new URL(path, import.meta.url), 'utf8');
}

/** The identifiers between `open` and the first line that closes the list, in order. */
function identifiers(text, open, close) {
  const start = text.indexOf(open);
  expect(start, `${open} not found`).to.be.greaterThan(-1);
  const end = text.indexOf(close, start);
  expect(end, `${close} not found after ${open}`).to.be.greaterThan(start);
  return text.slice(start + open.length, end)
    .split('\n')
    .map((line) => line.trim().replace(/,$/, ''))
    .filter((line) => /^[A-Za-z_$][\w$]*$/.test(line));
}

/*
 * A parameter name and the caller's variable name are allowed to differ in plurality or in the
 * `Controller`/`Handler` suffix, and several pairs do today (`trigger`/`triggerHandler`,
 * `siteEnrollmentsController`/`siteEnrollmentController`). Normalize those away and nothing else,
 * so near-identical siblings such as llmoCloudflare and llmoCloudFront stay distinguishable and a
 * swap between them still fails.
 */
function stem(name) {
  return name.toLowerCase()
    .replace(/(?:controller|handler)$/, '')
    .replace(/ies$/, 'y')
    .replace(/s$/, '');
}

describe('Route handler controller wiring', () => {
  const declared = identifiers(source('../../src/routes/index.js'), 'export default function getRouteHandlers(\n', '\n) {');
  const passed = identifiers(source('../../src/index.js'), 'getRouteHandlers(\n', '\n    );');

  it('declares a non-trivial positional controller list', () => {
    // Guard the guard: a parse that silently matched two empty lists would assert nothing.
    expect(declared.length).to.be.greaterThan(40);
    expect(declared).to.include('opportunitiesController');
    expect(declared).to.include('opportunityViewController');
    expect(new Set(declared.map(stem)).size).to.equal(declared.length);
  });

  it('passes every controller in the position getRouteHandlers declares it', () => {
    expect(passed.map(stem)).to.deep.equal(declared.map(stem));
  });
});
