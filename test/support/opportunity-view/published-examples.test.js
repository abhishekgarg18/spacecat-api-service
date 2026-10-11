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
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { expect } from 'chai';
import yaml from 'js-yaml';

/*
 * The published examples are part of the contract: they are what a consumer reads before writing
 * a line of code against this route. The rest of the suite validates BUILDER OUTPUT against the
 * schemas, which leaves the examples free to drift the moment a schema gains a required field --
 * and they did, silently, across several commits, because the only signal was a rising warning
 * count in a Redocly run nobody reads to the end. A consumer coding against a stale example
 * builds against a shape the route never returns.
 *
 * This is the same shape of guard as `test/routes/controller-wiring.test.js`: cheap, static, and
 * aimed at the class of mistake rather than the instance of it.
 */
describe('published lean opportunity-view examples', () => {
  const directory = new URL('../../../docs/openapi/', import.meta.url);
  const load = (file) => yaml.load(readFileSync(new URL(file, directory), 'utf8'));

  let validate;
  let examples;

  before(() => {
    const schemas = load('schemas.yaml');
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats(ajv);
    ajv.addSchema(Object.fromEntries(Object.entries(schemas)
      .filter(([name]) => name.startsWith('LeanOpportunity'))), 'lean');
    validate = ajv.compile({ $ref: 'lean#/LeanOpportunityView' });
    examples = Object.entries(load('examples.yaml'))
      .filter(([name]) => name.startsWith('lean-opportunity'));
  });

  it('covers every family, so a new family cannot ship undocumented', () => {
    // Not an exhaustive type list on purpose: one example per FAMILY is what the route's
    // `examples` block offers a consumer, and that block is the thing at risk of being forgotten.
    const types = examples.map(([, example]) => example?.value?.type);
    expect(examples.length).to.be.at.least(15);
    ['faq', 'summarization', 'prerender', 'info-gain', 'wikipedia-analysis', 'llm-blocked']
      .forEach((type) => expect(types).to.include(type));
  });

  it('every example validates against the schema it documents', () => {
    const failures = examples
      .filter(([, example]) => !validate(example?.value))
      /*
       * `oneOf` reports the union of every branch's complaints, so the raw error list names
       * fields from families the example has nothing to do with. Report the example's own `type`
       * and let the reader open that branch, rather than printing a hundred irrelevant names.
       */
      .map(([name, example]) => `${name} (type=${example?.value?.type})`);
    expect(failures, `examples that no longer match their schema: ${failures.join(', ')}`)
      .to.deep.equal([]);
  });
});
