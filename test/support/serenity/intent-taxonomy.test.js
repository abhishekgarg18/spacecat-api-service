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

import {
  parseSerenityIntent,
  inspectSerenityIntent,
  SERENITY_INTENT_VALUES,
  PROMPT_INTENT_MIN_CONFIDENCE,
  SERENITY_INTENT_CATEGORY_SPEC,
} from '../../../src/support/serenity/intent-taxonomy.js';
import * as taxonomy from '../../../src/support/serenity/intent-taxonomy.js';

const EXAMPLE_KEYS = ['intent', 'language', 'pairId', 'rule', 'text', 'vertical'];

// Required rule annotations and the intent each implies; other rules may be added.
const RULE_INTENTS = Object.freeze({
  'provider-identification': 'Commercial',
  'comparative-research': 'Commercial',
  'single-brand-research': 'Commercial',
  explanation: 'Informational',
  'personal-recommendation': 'Task',
  'procedural-guidance': 'Task',
  'direct-purchase-or-signup': 'Transactional',
  'destination-lookup': 'Navigational',
});

const REQUIRED_BOUNDARY_PAIRS = [
  ['explanation', 'provider-identification'],
  ['personal-recommendation', 'provider-identification'],
  ['explanation', 'procedural-guidance'],
  ['comparative-research', 'personal-recommendation'],
  ['direct-purchase-or-signup', 'single-brand-research'],
  ['destination-lookup', 'single-brand-research'],
];

// Real product names the previously calibrated prompt used as inline examples.
const REAL_BRAND_NAMES = [
  'Adobe', 'Firefly', 'Photoshop', 'Creative Cloud', 'Figma', 'Sketch', 'Notion', 'Confluence',
];

const OUTPUT_CONTRACT = [
  'Output requirements (strict): Reply with ONLY valid JSON. Response is limited to ~150 tokens, so keep it short.',
  'Output format: {"intent": "<category>", "confidence": 0.0-1.0, "reasoning": "<one brief sentence>"}',
  'Do not include markdown, code fences, or any text outside the JSON object.',
].join('\n');

function serenityExamples() {
  const examples = taxonomy.SERENITY_INTENT_EXAMPLES;
  expect(examples, 'SERENITY_INTENT_EXAMPLES export').to.be.an('array').that.is.not.empty;
  return examples;
}

function examplesByPair(examples) {
  const pairs = new Map();
  examples.filter((example) => example.pairId !== null).forEach((example) => {
    pairs.set(example.pairId, [...(pairs.get(example.pairId) || []), example]);
  });
  return pairs;
}

function decisionRules(prompt) {
  const lines = prompt.split('\n');
  const start = lines.indexOf('Decision rules:');
  expect(start, 'Decision rules section').to.be.at.least(0);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => !line.startsWith('- '));
  return end === -1 ? rest : rest.slice(0, end);
}

describe('intent-taxonomy.js — parseSerenityIntent (serenity-docs#32)', () => {
  it('returns the bare value for a valid value at/above the confidence floor', () => {
    expect(parseSerenityIntent({ intent: 'Task', confidence: PROMPT_INTENT_MIN_CONFIDENCE }))
      .to.equal('Task');
    expect(parseSerenityIntent({ intent: 'Informational', confidence: 0.99 }))
      .to.equal('Informational');
  });

  it('accepts every canonical value', () => {
    SERENITY_INTENT_VALUES.forEach((value) => {
      expect(parseSerenityIntent({ intent: value, confidence: 1 })).to.equal(value);
    });
  });

  it('returns null for a value outside the 5 canonical Capitalized literals (case-sensitive)', () => {
    expect(parseSerenityIntent({ intent: 'informational', confidence: 1 })).to.equal(null);
    expect(parseSerenityIntent({ intent: 'not-a-real-value', confidence: 1 })).to.equal(null);
    expect(parseSerenityIntent({ intent: undefined, confidence: 1 })).to.equal(null);
  });

  it('returns null when confidence is below the validity floor', () => {
    expect(parseSerenityIntent({ intent: 'Task', confidence: PROMPT_INTENT_MIN_CONFIDENCE - 0.01 }))
      .to.equal(null);
  });

  it('returns null when confidence is missing, non-numeric, or non-finite', () => {
    expect(parseSerenityIntent({ intent: 'Task' })).to.equal(null);
    expect(parseSerenityIntent({ intent: 'Task', confidence: 'high' })).to.equal(null);
    expect(parseSerenityIntent({ intent: 'Task', confidence: NaN })).to.equal(null);
    expect(parseSerenityIntent({ intent: 'Task', confidence: Infinity })).to.equal(null);
  });

  it('returns null for a garbled/empty parsed body', () => {
    expect(parseSerenityIntent({})).to.equal(null);
    expect(parseSerenityIntent(null)).to.equal(null);
    expect(parseSerenityIntent(undefined)).to.equal(null);
  });

  it('exposes the category spec with the fixed per-call timeout, not env-driven', () => {
    expect(SERENITY_INTENT_CATEGORY_SPEC.parseResult).to.equal(parseSerenityIntent);
    expect(SERENITY_INTENT_CATEGORY_SPEC.invokeTimeoutMs).to.be.a('number').greaterThan(0);
    expect(SERENITY_INTENT_CATEGORY_SPEC.systemPrompt).to.be.a('string').with.length.greaterThan(0);
  });
});

describe('intent-taxonomy.js — inspectSerenityIntent (serenity-docs#32 observability)', () => {
  it('returns ok with the bare value and surfaced fields for a valid, confident result', () => {
    const r = inspectSerenityIntent({ intent: 'Task', confidence: 0.97, reasoning: 'delegated pick' });
    expect(r).to.deep.equal({
      value: 'Task', reason: 'ok', confidence: 0.97, reasoning: 'delegated pick',
    });
  });

  it('flags a recognized value below the confidence floor as low_confidence, still tag null', () => {
    const r = inspectSerenityIntent({
      intent: 'Commercial', confidence: PROMPT_INTENT_MIN_CONFIDENCE - 0.01, reasoning: 'unsure',
    });
    expect(r.value).to.equal(null);
    expect(r.reason).to.equal('low_confidence');
    expect(r.reasoning).to.equal('unsure');
  });

  it('flags an unrecognized/garbled value as invalid_value before the confidence check', () => {
    expect(inspectSerenityIntent({ intent: 'nope', confidence: 0.99 }).reason).to.equal('invalid_value');
    expect(inspectSerenityIntent({}).reason).to.equal('invalid_value');
    expect(inspectSerenityIntent(null).reason).to.equal('invalid_value');
  });

  it('defaults reasoning to an empty string when absent or non-string', () => {
    expect(inspectSerenityIntent({ intent: 'Task', confidence: 1 }).reasoning).to.equal('');
    expect(inspectSerenityIntent({ intent: 'Task', confidence: 1, reasoning: 42 }).reasoning).to.equal('');
  });

  it('parseSerenityIntent is the value projection of inspectSerenityIntent', () => {
    const parsed = { intent: 'Navigational', confidence: 0.9, reasoning: 'go to site' };
    expect(parseSerenityIntent(parsed)).to.equal(inspectSerenityIntent(parsed).value);
    expect(parseSerenityIntent({ intent: 'x' })).to.equal(inspectSerenityIntent({ intent: 'x' }).value);
  });
});

describe('intent-taxonomy.js — classification policy contract', () => {
  it('keeps the five-value intent vocabulary', () => {
    expect(Object.isFrozen(SERENITY_INTENT_VALUES)).to.equal(true);
    expect([...SERENITY_INTENT_VALUES].sort()).to.deep.equal(
      ['Commercial', 'Informational', 'Navigational', 'Task', 'Transactional'],
    );
  });

  it('keeps the confidence floor, per-call timeout and category spec shape', () => {
    expect(PROMPT_INTENT_MIN_CONFIDENCE).to.equal(0.5);
    expect(taxonomy.PER_CALL_MS).to.equal(3000);
    expect(Object.isFrozen(SERENITY_INTENT_CATEGORY_SPEC)).to.equal(true);
    expect(Object.keys(SERENITY_INTENT_CATEGORY_SPEC).sort())
      .to.deep.equal(['invokeTimeoutMs', 'parseResult', 'systemPrompt']);
    expect(SERENITY_INTENT_CATEGORY_SPEC.systemPrompt)
      .to.equal(taxonomy.SERENITY_INTENT_SYSTEM_PROMPT);
    expect(SERENITY_INTENT_CATEGORY_SPEC.invokeTimeoutMs).to.equal(taxonomy.PER_CALL_MS);
  });

  it('overrides only the timeout in the frozen background category spec', () => {
    expect(taxonomy.BACKGROUND_PER_CALL_MS).to.equal(10000);
    const background = taxonomy.SERENITY_BACKGROUND_INTENT_CATEGORY_SPEC;
    expect(Object.isFrozen(background)).to.equal(true);
    expect(background).to.not.equal(SERENITY_INTENT_CATEGORY_SPEC);
    expect(background).to.deep.equal({
      ...SERENITY_INTENT_CATEGORY_SPEC,
      invokeTimeoutMs: 10000,
    });
    expect(background.parseResult).to.equal(SERENITY_INTENT_CATEGORY_SPEC.parseResult);
    expect(SERENITY_INTENT_CATEGORY_SPEC.invokeTimeoutMs).to.equal(3000);
  });

  it('keeps the single-category task and strict JSON output instructions in the system prompt', () => {
    const prompt = taxonomy.SERENITY_INTENT_SYSTEM_PROMPT;
    expect(prompt).to.include('exactly one of 5 categories');
    SERENITY_INTENT_VALUES.forEach((value) => {
      expect(prompt, value).to.include(`**${value}**`);
    });
    expect(prompt).to.include(OUTPUT_CONTRACT);
  });

  it('exports frozen, JSON-serializable examples with the {text, intent, language, vertical, rule, pairId} shape', () => {
    const examples = serenityExamples();
    expect(Object.isFrozen(examples)).to.equal(true);
    examples.forEach((example) => {
      expect(Object.isFrozen(example), example.text).to.equal(true);
      expect(Object.keys(example).sort(), example.text).to.deep.equal(EXAMPLE_KEYS);
      EXAMPLE_KEYS.filter((key) => key !== 'pairId').forEach((key) => {
        expect(example[key], `${key} of ${example.text}`).to.be.a('string').that.is.not.empty;
      });
      if (example.pairId !== null) {
        expect(example.pairId, example.text).to.be.a('string').that.is.not.empty;
      }
      expect(() => new Intl.Locale(example.language), example.text).to.not.throw();
    });
    expect(JSON.parse(JSON.stringify(examples))).to.deep.equal(examples);
    expect(new Set(examples.map((example) => example.text)).size).to.equal(examples.length);
  });

  it('labels every example with one of the five intents, consistent with its rule', () => {
    serenityExamples().forEach((example) => {
      expect(SERENITY_INTENT_VALUES, example.text).to.include(example.intent);
      if (Object.hasOwn(RULE_INTENTS, example.rule)) {
        expect(example.intent, example.text).to.equal(RULE_INTENTS[example.rule]);
      }
    });
  });

  it('demonstrates every required classification rule and every intent', () => {
    const examples = serenityExamples();
    expect(examples.map((example) => example.rule))
      .to.include.members(Object.keys(RULE_INTENTS));
    expect(examples.map((example) => example.intent))
      .to.include.members([...SERENITY_INTENT_VALUES]);
  });

  it('spans at least five primary languages and five industries', () => {
    const examples = serenityExamples();
    const primaryLanguages = new Set(
      examples.map((example) => new Intl.Locale(example.language).language),
    );
    expect(primaryLanguages.size).to.be.at.least(5);
    expect(new Set(examples.map((example) => example.vertical)).size).to.be.at.least(5);
  });

  it('groups examples into same-language, same-industry contrast pairs with different intents', () => {
    examplesByPair(serenityExamples()).forEach((pair, pairId) => {
      expect(pair, pairId).to.have.length(2);
      const [first, second] = pair;
      expect(first.language, pairId).to.equal(second.language);
      expect(first.vertical, pairId).to.equal(second.vertical);
      expect(first.intent, pairId).to.not.equal(second.intent);
    });
  });

  it('covers each required intent boundary with a contrast pair', () => {
    const covered = new Set(
      [...examplesByPair(serenityExamples()).values()]
        .map((pair) => pair.map((example) => example.rule).sort().join('|')),
    );
    REQUIRED_BOUNDARY_PAIRS.forEach((rules) => {
      expect(covered, rules.join(' vs ')).to.include([...rules].sort().join('|'));
    });
  });

  it('keeps personal recommendations as Task within the provider-identification decision rule', () => {
    const providerRules = decisionRules(taxonomy.SERENITY_INTENT_SYSTEM_PROMPT)
      .filter((line) => line.includes('**Commercial**') && /identif/i.test(line));
    expect(providerRules).to.have.length(1);
    const [providerRule] = providerRules;
    expect(providerRule).to.include('**Task**');
    expect(providerRule).to.match(/recommend/i);
  });

  it('uses the [Brand] placeholder for single-brand examples', () => {
    serenityExamples()
      .filter((example) => ['single-brand-research', 'destination-lookup'].includes(example.rule))
      .forEach((example) => {
        expect(example.text).to.include('[Brand]');
      });
  });

  it('keeps real brand names out of the examples and the system prompt', () => {
    const texts = [
      ...serenityExamples().map((example) => example.text),
      taxonomy.SERENITY_INTENT_SYSTEM_PROMPT,
    ];
    REAL_BRAND_NAMES.forEach((name) => {
      const pattern = new RegExp(`\\b${name}\\b`);
      texts.forEach((text) => {
        expect(text, name).to.not.match(pattern);
      });
    });
  });

  it('renders every example into the system prompt next to its intent', () => {
    const lines = taxonomy.SERENITY_INTENT_SYSTEM_PROMPT.split('\n');
    serenityExamples().forEach((example) => {
      const rendered = lines.some(
        (line) => line.includes(example.text) && line.includes(example.intent),
      );
      expect(rendered, example.text).to.equal(true);
    });
  });
});
