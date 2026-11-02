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

/*
 * The Prerender `mode` bodies (LLMO-8464) are not views of the union, so their examples are named
 * `opportunity-view-prerender-*` and validated here against their own schemas.
 */
describe('published prerender mode examples', () => {
  const directory = new URL('../../../docs/openapi/', import.meta.url);
  const load = (file) => yaml.load(readFileSync(new URL(file, directory), 'utf8'));
  const SCHEMAS = {
    'opportunity-view-prerender-summary-only': 'LeanOpportunityPrerenderSummaryOnly',
    'opportunity-view-prerender-ai-summary-matches': 'LeanOpportunityPrerenderAiSummaryMatches',
  };

  let ajv;
  let examples;

  before(() => {
    const schemas = load('schemas.yaml');
    ajv = new Ajv({ strict: false, allErrors: true });
    addFormats(ajv);
    ajv.addSchema(Object.fromEntries(Object.entries(schemas)
      .filter(([name]) => name.startsWith('LeanOpportunity'))), 'lean');
    examples = load('examples.yaml');
  });

  it('ships one example per mode, each valid against its own schema and not the view union', () => {
    const union = ajv.compile({ $ref: 'lean#/LeanOpportunityView' });
    expect(Object.keys(examples).filter((name) => name.startsWith('opportunity-view-prerender-')))
      .to.have.members(Object.keys(SCHEMAS));
    Object.entries(SCHEMAS).forEach(([name, schema]) => {
      const validate = ajv.compile({ $ref: `lean#/${schema}` });
      const { value } = examples[name];
      expect(validate(value), `${name}: ${JSON.stringify(validate.errors)}`).to.equal(true);
      expect(union(value), name).to.equal(false);
    });
  });
});

/*
 * The opportunity index has its own examples and its own root schema. They are named
 * `opportunity-index-*`, not `lean-opportunity-*`, because the harness above validates every
 * `lean-opportunity*` example against the view union and a differently named example is never
 * validated at all. The `LeanOpportunity*` schemas share one ajv group, so the index schemas
 * resolve their own `$ref`s.
 */
describe('published opportunity index examples', () => {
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
    validate = ajv.compile({ $ref: 'lean#/LeanOpportunityIndex' });
    examples = Object.entries(load('examples.yaml'))
      .filter(([name]) => name.startsWith('opportunity-index-')
        && !name.startsWith('opportunity-index-cards-'));
  });

  const values = () => examples.map(([, example]) => example.value);
  const rows = () => values().flatMap((value) => value.rows);

  it('ships the four documented examples', () => {
    expect(examples.map(([name]) => name).sort()).to.deep.equal([
      'opportunity-index-all',
      'opportunity-index-brand-fallback',
      'opportunity-index-brand-matched',
      'opportunity-index-counts-unavailable',
    ]);
  });

  it('every example validates against LeanOpportunityIndex', () => {
    const failures = examples
      .filter(([, example]) => !validate(example.value))
      .map(([name]) => `${name}: ${JSON.stringify(validate.errors)}`);
    expect(failures, failures.join('\n')).to.deep.equal([]);
  });

  it('together they show what a consumer has to handle', () => {
    expect(new Set(rows().map((row) => row.hasView))).to.deep.equal(new Set([true, false]));
    expect(new Set(values().map((value) => value.scope.brandSiteMatch)))
      .to.deep.equal(new Set(['all-brands', 'matched', 'none-fell-back-to-all']));
    const withUnavailable = values().filter((value) => value.scope.unavailableSiteIds);
    expect(withUnavailable).to.have.length(1);
    expect(withUnavailable[0].warnings).to.include('opportunities-unavailable');
    expect(withUnavailable[0].scope.unavailableSiteIds.every((id) => (
      withUnavailable[0].scope.siteIds.includes(id)))).to.equal(true);
    const errorPages = ['llm-error-pages-404', 'llm-error-pages-403', 'llm-error-pages-5xx'];
    // A zero on a type the hiding rule does not cover, and a positive count.
    expect(rows().some((row) => row.activeSuggestions === 0 && !errorPages.includes(row.type)))
      .to.equal(true);
    expect(rows().some((row) => row.activeSuggestions > 0)).to.equal(true);
    // A zero-active error-page row would not be listed at all.
    expect(rows().filter((row) => errorPages.includes(row.type) && row.activeSuggestions === 0))
      .to.deep.equal([]);
  });

  it('shows the degraded count: null on every row, with its warning', () => {
    const degraded = values().filter((value) => value.warnings?.includes('suggestions-count-unavailable'));
    expect(degraded).to.have.length(1);
    expect(degraded[0].rows.length).to.be.greaterThan(0);
    degraded[0].rows.forEach((row) => expect(row.activeSuggestions).to.equal(null));
    // Only the degraded example carries a null.
    values().filter((value) => value !== degraded[0]).flatMap((value) => value.rows)
      .forEach((row) => expect(row.activeSuggestions).to.be.a('number'));
  });

  it('rows carry exactly the eleven documented keys and no heavy content', () => {
    rows().forEach((row) => {
      expect(Object.keys(row)).to.have.members([
        'id', 'siteId', 'siteBaseURL', 'type', 'status', 'title', 'tags', 'createdAt', 'updatedAt',
        'hasView', 'activeSuggestions',
      ]);
    });
  });

  it('every row lists its tags, `isElmo` among them, and the examples show a social and an earned one', () => {
    rows().forEach((row) => {
      expect(row.tags).to.be.an('array').that.includes('isElmo');
      row.tags.forEach((tag) => expect(tag).to.be.a('string'));
    });
    const tags = rows().flatMap((row) => row.tags);
    expect(tags).to.include('social');
    expect(tags).to.include('earned');
  });
});

/*
 * Card mode has its own root schema (`LeanOpportunityIndexCards`) and its own examples, named
 * `opportunity-index-cards-*`. They were generated by the builder itself, so they also document
 * what the page does: the newest error page is brand-wide, the Robots card sits next to the
 * record card, and a site filter drops the Robots card.
 */
describe('published opportunity index card-mode examples', () => {
  const directory = new URL('../../../docs/openapi/', import.meta.url);
  const load = (file) => yaml.load(readFileSync(new URL(file, directory), 'utf8'));

  let validate;
  let validateRecords;
  let examples;

  before(() => {
    const schemas = load('schemas.yaml');
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats(ajv);
    ajv.addSchema(Object.fromEntries(Object.entries(schemas)
      .filter(([name]) => name.startsWith('LeanOpportunity'))), 'lean');
    validate = ajv.compile({ $ref: 'lean#/LeanOpportunityIndexCards' });
    validateRecords = ajv.compile({ $ref: 'lean#/LeanOpportunityIndex' });
    examples = Object.fromEntries(Object.entries(load('examples.yaml'))
      .filter(([name]) => name.startsWith('opportunity-index-cards-')));
  });

  it('ships the three documented examples', () => {
    expect(Object.keys(examples).sort()).to.deep.equal([
      'opportunity-index-cards-brand',
      'opportunity-index-cards-degraded',
      'opportunity-index-cards-page',
    ]);
  });

  it('every example validates against LeanOpportunityIndexCards, and none against records mode', () => {
    Object.entries(examples).forEach(([name, example]) => {
      expect(validate(example.value), `${name}: ${JSON.stringify(validate.errors)}`).to.equal(true);
      // The two bodies are distinguishable, so the response's `oneOf` has one match.
      expect(validateRecords(example.value), name).to.equal(false);
    });
  });

  it('shows the sections in page order, a synthetic Robots card and unique card keys', () => {
    const { rows } = examples['opportunity-index-cards-brand'].value;
    const sections = rows.map((row) => row.card.section);
    expect(sections).to.deep.equal([...sections].sort((a, b) => (
      ['onsite', 'technical', 'offsite'].indexOf(a) - ['onsite', 'technical', 'offsite'].indexOf(b))));
    expect(new Set(sections)).to.deep.equal(new Set(['onsite', 'technical', 'offsite']));
    const robots = rows.filter((row) => row.type === 'llm-blocked');
    expect(robots.map((row) => row.card.synthetic)).to.deep.equal([null, 'llm-blocked']);
    expect(new Set(rows.map((row) => row.card.key)).size).to.equal(rows.length);
    expect(rows.filter((row) => row.type === 'llm-error-pages-404')).to.have.length(1);
  });

  it('shows the degraded and site-filtered case', () => {
    const { value } = examples['opportunity-index-cards-degraded'];
    expect(value.warnings).to.deep.equal(['card-fields-unavailable', 'flags-unavailable']);
    expect(value.rows.every((row) => row.siteId === value.scope.siteId)).to.equal(true);
    expect(value.rows.some((row) => row.card.synthetic)).to.equal(false);
    value.rows.forEach((row) => expect(row.card.figures).to.deep.equal({
      issues: null, projectedTrafficLost: null, projectedTrafficValue: null,
    }));
  });

  it('shows the page filter: only cards with a page count, and a complete summary', () => {
    const { value } = examples['opportunity-index-cards-page'];
    expect(value.rows.every((row) => row.page.activeSuggestions >= 1)).to.equal(true);
    expect(value.rows.every((row) => row.card.synthetic === null)).to.equal(true);
    expect(value.page.complete).to.equal(true);
    expect(value.page.checkedCards + value.page.uncheckableCards)
      .to.be.at.least(value.rows.length);
    expect(value).to.not.have.property('warnings');
  });

  it('rejects a page member that is not the filter\'s shape', () => {
    const { value } = examples['opportunity-index-cards-page'];
    const broken = (patch) => validate({ ...value, ...patch });
    expect(broken({ page: { ...value.page, complete: 'yes' } })).to.equal(false);
    expect(broken({ page: { url: value.page.url } })).to.equal(false);
    const zero = { ...value.rows[0], page: { activeSuggestions: 0 } };
    expect(broken({ rows: [zero] })).to.equal(false);
    expect(broken({ warnings: ['page-suggestions-unknown'] })).to.equal(false);
    expect(broken({ warnings: ['page-suggestions-too-many'] })).to.equal(true);
  });
});
