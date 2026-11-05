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
import sinon from 'sinon';
import fs, {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EvalError,
  RULE,
  MAX_INPUT_CHARS,
  MINIMUM_CONFIDENCE,
  INVOKE_TIMEOUT_MS,
  GENERATION_SETTINGS,
  REQUIRED_CALIBRATION_CASES,
  REQUIRED_EXPERT_GOLD_CASES,
  CANDIDATE_TARGETS,
  sha256Hex,
  normalizeText,
  validateRow,
  validateManifest,
  computeCoverage,
  normalizeLanguageTag,
  detectLeakage,
  loadBaselineSnapshot,
  buildCategorySpecs,
  resolveDeploymentIdentity,
  computeInputHash,
  computeManifestIdentity,
  computeManifestAnnotationHash,
  canonicalStoredIntents,
  planPredictions,
  runPredictions,
  computeEffectiveOutcome,
  makeLiveClassify,
  computeProviderCommercialRecall,
  computeInformationalPrecision,
  computeTemplateConsistency,
  computeLatencyStats,
  computeBudgetDelta,
  computeFallbackStats,
  computeCalibrationChanges,
  computeTransitions,
  replayCardEffect,
  loadPredictionsArtifact,
  preflightPrivateOutput,
  writePrivateArtifact,
  parseOptions,
  runValidateCommand,
  runPredictCommand,
  runReportCommand,
  computeReportReadiness,
} from '../../scripts/serenity-intent-eval.mjs';
import * as evalScript from '../../scripts/serenity-intent-eval.mjs';
import {
  SERENITY_INTENT_EXAMPLES,
  SERENITY_INTENT_SYSTEM_PROMPT,
} from '../../src/support/serenity/intent-taxonomy.js';
import { classifierIdentity } from '../../src/support/serenity/intent-reclassification.js';

const SYSTEM_PROMPT = 'You are a user intent classifier for AI assistant queries about a brand.';
const SCRIPT_PATH = fileURLToPath(new URL('../../scripts/serenity-intent-eval.mjs', import.meta.url));

const SYNTHETIC_EXAMPLES = Object.freeze([
  {
    text: 'Which providers offer synthetic widgets?',
    intent: 'Commercial',
    language: 'en',
    vertical: 'retail',
    rule: 'provider-identification',
    pairId: 'synthetic-pair',
  },
  {
    text: 'How does a synthetic widget work?',
    intent: 'Informational',
    language: 'en',
    vertical: 'retail',
    rule: 'explanation',
    pairId: 'synthetic-pair',
  },
]);

const SCORER_PROVENANCE = Object.freeze({
  'card-effect-source-path': 'project-elmo-ui/src/utils/srTopicIntentAlignment.ts',
  'card-effect-source-revision': '0123456789abcdef0123456789abcdef01234567',
});

function makeBaselineSnapshot(overrides = {}) {
  const systemPrompt = overrides.systemPrompt ?? SYSTEM_PROMPT;
  return {
    schemaVersion: 1,
    sourceRevision: '6ece363c9dece466c40a1dd8e6d6f0fcdf49f487',
    sourcePath: 'src/support/serenity/intent-taxonomy.js',
    sourceHash: 'a'.repeat(64),
    systemPrompt,
    promptHash: sha256Hex(systemPrompt),
    intentValues: ['Informational', 'Task', 'Commercial', 'Transactional', 'Navigational'],
    minimumConfidence: MINIMUM_CONFIDENCE,
    invokeTimeoutMs: INVOKE_TIMEOUT_MS,
    generationSettings: { ...GENERATION_SETTINGS },
    ...overrides,
  };
}

const makeCandidateTaxonomy = (
  systemPrompt = 'candidate prompt text',
  createIntentClassifier = () => null,
  examples = SYNTHETIC_EXAMPLES,
) => ({
  SERENITY_INTENT_CATEGORY_SPEC: Object.freeze({
    systemPrompt,
    parseResult: (parsed) => parsed?.intent ?? null,
    invokeTimeoutMs: INVOKE_TIMEOUT_MS,
  }),
  SERENITY_INTENT_EXAMPLES: examples,
  createIntentClassifier: createIntentClassifier ?? (() => null),
});

function makeRow(overrides = {}) {
  return {
    caseId: 'case-1',
    libraryId: 'lib-a',
    projectId: 'proj-a',
    text: 'Best project management tools',
    language: 'en',
    industry: 'finance',
    storedIntent: null,
    storedSource: null,
    goldIntent: null,
    goldSource: null,
    templateGroup: null,
    rule: null,
    pairId: null,
    callerContext: 'create',
    storedIntents: null,
    topic: null,
    primaryIntent: null,
    volume: null,
    calibrationSet: false,
    adjudication: null,
    ...overrides,
  };
}

describe('serenity-intent-eval: manifest schema validation', () => {
  it('accepts a minimally complete row', () => {
    expect(validateRow(makeRow())).to.deep.equal([]);
  });

  it('rejects a row missing required string fields', () => {
    const errors = validateRow({
      caseId: '', libraryId: 'lib', projectId: 'p', language: 'en', industry: 'x',
    });
    expect(errors).to.include('caseId must be a non-empty string');
    expect(errors).to.include('text must be a non-empty string');
  });

  it('rejects an unrecognized storedIntent value', () => {
    const errors = validateRow(makeRow({ storedIntent: 'Bogus' }));
    expect(errors).to.include('storedIntent must be null or a canonical intent value');
  });

  it('rejects an unrecognized rule annotation', () => {
    const errors = validateRow(makeRow({ rule: 'not-a-real-rule' }));
    expect(errors).to.include('rule must be null or a known rule annotation');
  });

  it('rejects a row carrying both a templateGroup and a pairId', () => {
    const errors = validateRow(makeRow({ templateGroup: 'grp-1', pairId: 'pair-1' }));
    expect(errors).to.include('templateGroup and pairId are mutually exclusive');
  });

  it('accepts every known rule annotation', () => {
    for (const rule of Object.values(RULE)) {
      expect(validateRow(makeRow({ rule }))).to.deep.equal([]);
    }
  });

  it('flags duplicate case IDs across the manifest', () => {
    const result = validateManifest([makeRow({ caseId: 'dup' }), makeRow({ caseId: 'dup' })]);
    expect(result.ok).to.equal(false);
    expect(result.rowErrors.some((e) => e.errors.some((m) => m.includes('duplicate caseId')))).to.equal(true);
  });

  it('reports ok for an all-valid manifest', () => {
    const result = validateManifest([
      makeRow({ caseId: 'a', text: 'Best project management tools' }),
      makeRow({ caseId: 'b', text: 'How do I set up a glossary in my CMS?' }),
    ]);
    expect(result).to.deep.equal({ ok: true, rowErrors: [] });
  });

  it('rejects duplicate text re-entered under the same library/project', () => {
    const result = validateManifest([
      makeRow({
        caseId: 'a', libraryId: 'lib-a', projectId: 'proj-a', text: 'Best couch brands',
      }),
      makeRow({
        caseId: 'b', libraryId: 'lib-a', projectId: 'proj-a', text: '  best   COUCH brands',
      }),
    ]);
    expect(result.ok).to.equal(false);
    expect(result.rowErrors.find((e) => e.caseId === 'b').errors.some((m) => m.includes('duplicate text within library/project'))).to.equal(true);
  });

  it('does not conflate identical text occurring in different library/project (customer) contexts', () => {
    const result = validateManifest([
      makeRow({
        caseId: 'a', libraryId: 'lib-a', projectId: 'proj-a', text: 'Best couch brands',
      }),
      makeRow({
        caseId: 'b', libraryId: 'lib-b', projectId: 'proj-b', text: 'Best couch brands',
      }),
    ]);
    expect(result).to.deep.equal({ ok: true, rowErrors: [] });
  });

  // --- I6: stored-label source and human gold are independent dimensions ---
  describe('I6: gold eligibility is independent of stored-label source', () => {
    it('rejects an unrecognized storedSource value', () => {
      const errors = validateRow(makeRow({ storedSource: 'guessed' }));
      expect(errors).to.include('storedSource must be null or one of the known stored-label source values');
    });

    it('rejects an unrecognized goldSource value', () => {
      const errors = validateRow(makeRow({ goldSource: 'guessed' }));
      expect(errors).to.include('goldSource must be null or "expert"');
    });

    it('rejects an expert goldSource row with no goldIntent', () => {
      const errors = validateRow(makeRow({ goldSource: 'expert', goldIntent: null }));
      expect(errors).to.include('an expert goldSource row must declare a non-null goldIntent');
    });

    it('accepts an expert goldSource row that declares goldIntent, independent of storedSource', () => {
      const errors = validateRow(makeRow({
        storedSource: 'migration', goldSource: 'expert', goldIntent: 'Informational',
      }));
      expect(errors).to.deep.equal([]);
    });
  });

  // --- I7: calibration-set membership and adjudication annotations ---
  describe('I7: calibration annotations', () => {
    it('rejects a non-boolean calibrationSet', () => {
      const errors = validateRow(makeRow({ calibrationSet: 'yes' }));
      expect(errors).to.include('calibrationSet must be a boolean when present');
    });

    it('rejects a non-string adjudication', () => {
      const errors = validateRow(makeRow({ adjudication: 42 }));
      expect(errors).to.include('adjudication must be a string when present');
    });

    it('accepts a calibration row with an adjudication note', () => {
      const errors = validateRow(makeRow({ calibrationSet: true, adjudication: 'reviewed by X on 2026-10-27' }));
      expect(errors).to.deep.equal([]);
    });
  });

  // --- I4: caller-context modeling for the fallback ladder ---
  describe('I4: caller-context and stored-intents-set schema', () => {
    it('rejects an unrecognized callerContext', () => {
      const errors = validateRow(makeRow({ callerContext: 'bogus' }));
      expect(errors).to.include('callerContext must be "create" or "reclassify"');
    });

    it('rejects a non-canonical storedIntents entry', () => {
      const errors = validateRow(makeRow({ callerContext: 'reclassify', storedIntents: ['Nope'] }));
      expect(errors).to.include('storedIntents must be an array of canonical intent values');
    });

    it('accepts a reclassify row with zero, one, or multiple stored intents', () => {
      for (const storedIntents of [[], ['Task'], ['Task', 'Commercial']]) {
        expect(validateRow(makeRow({ callerContext: 'reclassify', storedIntents }))).to.deep.equal([]);
      }
    });
  });

  // --- I1: optional card-effect metadata ---
  describe('I1: optional topic/primaryIntent/volume metadata', () => {
    it('rejects a blank topic or primaryIntent when present', () => {
      expect(validateRow(makeRow({ topic: '' }))).to.include('topic must be a non-empty string when present');
      expect(validateRow(makeRow({ primaryIntent: '' })))
        .to.include('primaryIntent must be a non-empty string when present');
    });

    it('rejects a negative or non-finite volume', () => {
      expect(validateRow(makeRow({ volume: -1 }))).to.include('volume must be a non-negative finite number when present');
    });

    it('accepts a fully-annotated card-effect row', () => {
      const errors = validateRow(makeRow({ topic: 'returns policy', primaryIntent: 'Informational', volume: 100 }));
      expect(errors).to.deep.equal([]);
    });
  });
});

describe('serenity-intent-eval: corpus coverage', () => {
  it('passes when languages, industries and library share meet the gates', () => {
    const rows = [
      makeRow({
        caseId: '1', libraryId: 'a', language: 'en', industry: 'finance',
      }),
      makeRow({
        caseId: '2', libraryId: 'b', language: 'pt', industry: 'retail',
      }),
      makeRow({
        caseId: '3', libraryId: 'c', language: 'de', industry: 'travel',
      }),
      makeRow({
        caseId: '4', libraryId: 'd', language: 'es', industry: 'health',
      }),
    ];
    const coverage = computeCoverage(rows);
    expect(coverage.ok).to.equal(true);
    expect(coverage.languageCount).to.equal(4);
    expect(coverage.industryCount).to.equal(4);
    expect(coverage.maxLibraryShare).to.equal(0.25);
  });

  it('flags fewer than the minimum languages or industries', () => {
    const rows = [
      makeRow({ caseId: '1', language: 'en', industry: 'finance' }),
      makeRow({ caseId: '2', language: 'en', industry: 'finance' }),
    ];
    const coverage = computeCoverage(rows);
    expect(coverage.ok).to.equal(false);
    expect(coverage.violations.some((v) => v.includes('languages'))).to.equal(true);
    expect(coverage.violations.some((v) => v.includes('industries'))).to.equal(true);
  });

  it('flags a single source library exceeding the 50% share cap (named cohort is not compliant)', () => {
    const rows = [
      ...Array.from({ length: 6 }, (_, i) => makeRow({
        caseId: `library-x-${i}`, libraryId: 'library-x', language: ['en', 'pt', 'de', 'es'][i % 4], industry: ['finance', 'retail', 'travel', 'health'][i % 4],
      })),
      makeRow({
        caseId: 'other-1', libraryId: 'other', language: 'en', industry: 'finance',
      }),
    ];
    const coverage = computeCoverage(rows);
    expect(coverage.ok).to.equal(false);
    expect(coverage.maxLibraryShare).to.be.greaterThan(0.5);
    expect(coverage.violations.some((v) => v.includes('library exceeds'))).to.equal(true);
  });

  it('counts languages, not locales: en-US/en-GB/en-CA/en-AU are one language', () => {
    const rows = ['en-US', 'en-GB', 'en-CA', 'en-AU'].map((language, i) => makeRow({
      caseId: `loc-${i}`, language, industry: ['finance', 'retail', 'travel', 'health'][i],
    }));
    const coverage = computeCoverage(rows);
    expect(coverage.languageCount).to.equal(1);
    expect(coverage.ok).to.equal(false);
    expect(coverage.violations.some((v) => v.includes('languages'))).to.equal(true);
  });

  it('treats de-CH and de as the same language (no territory-to-language inference)', () => {
    expect(normalizeLanguageTag('de-CH')).to.equal('de');
    expect(normalizeLanguageTag('de')).to.equal('de');
    const rows = [
      makeRow({ caseId: '1', language: 'de-CH', industry: 'finance' }),
      makeRow({ caseId: '2', language: 'de', industry: 'retail' }),
    ];
    expect(computeCoverage(rows).languageCount).to.equal(1);
  });
});

describe('serenity-intent-eval: leakage between the heldout manifest and few-shot examples', () => {
  it('detects a manifest case whose text matches a Task-2-shaped example verbatim', () => {
    const rows = [makeRow({ caseId: 'leak-1', text: 'Can you recommend a couch for my apartment?' })];
    const examples = [{
      text: 'Can you recommend a couch for my apartment?', intent: 'Task', language: 'en', vertical: 'furniture', rule: 'personal-delegation', pairId: null,
    }];
    expect(detectLeakage(rows, examples)).to.deep.equal(['leak-1']);
  });

  it('matches case-insensitively and across incidental whitespace', () => {
    const rows = [makeRow({ caseId: 'leak-2', text: '  Best  COUCH brands  ' })];
    const examples = [{
      text: 'best couch brands', intent: 'Commercial', language: 'en', vertical: 'furniture', rule: 'single_brand_research', pairId: null,
    }];
    expect(detectLeakage(rows, examples)).to.deep.equal(['leak-2']);
  });

  it('reports no leakage when no texts overlap (few-shots are not heldout evaluation)', () => {
    const rows = [makeRow({ caseId: 'clean-1', text: 'Unique held-out prompt text' })];
    const examples = [{
      text: 'completely different example', intent: 'Task', language: 'en', vertical: 'furniture', rule: null, pairId: null,
    }];
    expect(detectLeakage(rows, examples)).to.deep.equal([]);
  });

  it('normalizeText collapses whitespace and case', () => {
    expect(normalizeText('  Foo   Bar\n')).to.equal('foo bar');
  });
});

describe('I-1(a): leakage is checked against the candidate\'s actual few-shot examples', () => {
  const { assessLeakage, computeExampleSetHash } = evalScript;
  const cleanRows = () => [makeRow({ caseId: 'clean-1', text: 'Unique held-out prompt text' })];

  it('hashes the example set independently of order and changes when any example changes', () => {
    const shippedHash = computeExampleSetHash(SERENITY_INTENT_EXAMPLES);
    const reordered = [...SERENITY_INTENT_EXAMPLES].reverse();
    expect(computeExampleSetHash(reordered)).to.equal(shippedHash);
    const exported = JSON.parse(JSON.stringify(SERENITY_INTENT_EXAMPLES));
    expect(computeExampleSetHash(exported)).to.equal(shippedHash);
    const editFirst = (change) => exported.map(
      (example, i) => (i === 0 ? { ...example, ...change } : example),
    );
    expect(computeExampleSetHash(editFirst({ text: `${exported[0].text} edited` }))).to.not.equal(shippedHash);
    expect(computeExampleSetHash(editFirst({ intent: 'Task' }))).to.not.equal(shippedHash);
  });

  it('records the real example count and hash of the shipped taxonomy when no export is supplied', () => {
    const leakage = assessLeakage(cleanRows(), SERENITY_INTENT_EXAMPLES);
    expect(leakage.status).to.equal('checked_clean');
    expect(leakage.caseIds).to.deep.equal([]);
    expect(leakage.exampleSet).to.deep.equal({
      count: SERENITY_INTENT_EXAMPLES.length,
      hash: computeExampleSetHash(SERENITY_INTENT_EXAMPLES),
      suppliedHash: null,
    });
  });

  it('detects a manifest case that repeats a shipped few-shot example without any operator export', () => {
    const rows = [
      ...cleanRows(),
      makeRow({ caseId: 'leak-1', text: `  ${SERENITY_INTENT_EXAMPLES[3].text.toUpperCase()} ` }),
    ];
    const leakage = assessLeakage(rows, SERENITY_INTENT_EXAMPLES);
    expect(leakage.status).to.equal('checked_leaking');
    expect(leakage.caseIds).to.deep.equal(['leak-1']);
  });

  it('never reports clean for an empty candidate example set', () => {
    for (const examples of [[], undefined]) {
      const leakage = assessLeakage(cleanRows(), examples);
      expect(leakage.status).to.equal('example_set_empty');
      expect(leakage.exampleSet.count).to.equal(0);
    }
  });

  it('refuses an empty operator export instead of reading it as a clean check', () => {
    const leakage = assessLeakage(cleanRows(), SERENITY_INTENT_EXAMPLES, []);
    expect(leakage.status).to.equal('example_set_mismatch');
    expect(leakage.exampleSet.count).to.equal(SERENITY_INTENT_EXAMPLES.length);
    expect(leakage.exampleSet.suppliedHash).to.equal(computeExampleSetHash([]));
  });

  it('refuses a stale operator export and still reports leakage against the shipped examples', () => {
    const stale = SERENITY_INTENT_EXAMPLES.slice(1);
    const rows = [...cleanRows(), makeRow({ caseId: 'leak-0', text: SERENITY_INTENT_EXAMPLES[0].text })];
    const leakage = assessLeakage(rows, SERENITY_INTENT_EXAMPLES, stale);
    expect(leakage.status).to.equal('example_set_mismatch');
    expect(leakage.caseIds).to.deep.equal(['leak-0']);
  });

  it('accepts an operator export only when it is exactly the shipped example set', () => {
    const exported = JSON.parse(JSON.stringify([...SERENITY_INTENT_EXAMPLES].reverse()));
    const leakage = assessLeakage(cleanRows(), SERENITY_INTENT_EXAMPLES, exported);
    expect(leakage.status).to.equal('checked_clean');
    expect(leakage.exampleSet.suppliedHash).to.equal(leakage.exampleSet.hash);
  });
});

describe('serenity-intent-eval: baseline pinning to source revision 6ece363c9', () => {
  let dir;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'serenity-eval-baseline-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('loads a well-formed, internally-consistent snapshot', () => {
    const file = join(dir, 'baseline.json');
    writeFileSync(file, JSON.stringify(makeBaselineSnapshot()));
    const snapshot = loadBaselineSnapshot(file);
    expect(snapshot.sourceRevision).to.match(/^6ece363c9/);
    expect(snapshot.promptHash).to.equal(sha256Hex(SYSTEM_PROMPT));
  });

  it('rejects a snapshot whose promptHash no longer matches its systemPrompt text (edited after capture)', () => {
    const file = join(dir, 'baseline.json');
    const tampered = makeBaselineSnapshot();
    tampered.systemPrompt = `${tampered.systemPrompt} edited`;
    writeFileSync(file, JSON.stringify(tampered));
    expect(() => loadBaselineSnapshot(file)).to.throw(EvalError, /promptHash/);
  });

  it('rejects a snapshot not pinned to the approved source revision', () => {
    const file = join(dir, 'baseline.json');
    writeFileSync(file, JSON.stringify(makeBaselineSnapshot({ sourceRevision: 'deadbeef00' })));
    expect(() => loadBaselineSnapshot(file)).to.throw(EvalError, /6ece363c9/);
  });

  it('rejects a snapshot whose generation settings drifted from the approved contract', () => {
    const file = join(dir, 'baseline.json');
    const drifted = makeBaselineSnapshot();
    drifted.generationSettings = { ...drifted.generationSettings, maxTokens: 151 };
    writeFileSync(file, JSON.stringify(drifted));
    expect(() => loadBaselineSnapshot(file)).to.throw(EvalError);
  });

  it('rejects malformed JSON without leaking the raw file content in the error', () => {
    const file = join(dir, 'baseline.json');
    writeFileSync(file, '{not json');
    expect(() => loadBaselineSnapshot(file)).to.throw(EvalError, /not valid JSON/);
  });
});

describe('serenity-intent-eval: shared category spec between baseline and candidate', () => {
  it('replaces only the system prompt, reusing the production parseResult/invokeTimeoutMs for both variants', () => {
    const baselineSnapshot = makeBaselineSnapshot();
    const taxonomy = makeCandidateTaxonomy('candidate prompt text');
    const specs = buildCategorySpecs(baselineSnapshot, taxonomy);
    expect(specs.candidate).to.equal(taxonomy.SERENITY_INTENT_CATEGORY_SPEC);
    expect(specs.baseline.systemPrompt).to.equal(baselineSnapshot.systemPrompt);
    expect(specs.baseline.parseResult).to.equal(taxonomy.SERENITY_INTENT_CATEGORY_SPEC.parseResult);
    expect(specs.baseline.invokeTimeoutMs).to.equal(specs.candidate.invokeTimeoutMs);
  });

  it('refuses to build specs when the candidate invoke timeout has drifted from the approved 3000ms budget', () => {
    const baselineSnapshot = makeBaselineSnapshot();
    const taxonomy = {
      SERENITY_INTENT_CATEGORY_SPEC: Object.freeze({
        systemPrompt: 'x', parseResult: () => null, invokeTimeoutMs: 5000,
      }),
    };
    expect(() => buildCategorySpecs(baselineSnapshot, taxonomy)).to.throw(EvalError, /3000ms/);
  });
});

describe('serenity-intent-eval: deployment identity resolution', () => {
  it('prefers the classifier-scoped deployment override', () => {
    const identity = resolveDeploymentIdentity({
      PROMPT_INTENT_CLASSIFICATION_DEPLOYMENT_NAME: 'scoped',
      AZURE_OPEN_AI_API_DEPLOYMENT_NAME: 'shared',
      AZURE_OPEN_AI_API_VERSION: '2024-01-01',
    });
    expect(identity).to.deep.equal({ deploymentName: 'scoped', apiVersion: '2024-01-01' });
  });

  it('falls back to the shared deployment, then to null', () => {
    expect(resolveDeploymentIdentity({ AZURE_OPEN_AI_API_DEPLOYMENT_NAME: 'shared' }).deploymentName)
      .to.equal('shared');
    expect(resolveDeploymentIdentity({})).to.deep.equal({ deploymentName: null, apiVersion: null });
  });
});

describe('serenity-intent-eval: no-call-by-default prediction planning', () => {
  it('plans every case with hashes/settings but never includes raw prompt text', () => {
    const baselineSnapshot = makeBaselineSnapshot();
    const taxonomy = makeCandidateTaxonomy('candidate prompt text');
    const rows = [makeRow({ caseId: 'c1', text: 'x'.repeat(2500) })];
    const plans = planPredictions(rows, {
      baselineSnapshot,
      candidateTaxonomy: taxonomy,
      env: { AZURE_OPEN_AI_API_DEPLOYMENT_NAME: 'gpt-4.1', AZURE_OPEN_AI_API_VERSION: '2024-01-01' },
    });
    expect(plans).to.have.lengthOf(1);
    const [plan] = plans;
    expect(plan.caseId).to.equal('c1');
    expect(plan.inputHash).to.equal(computeInputHash(rows[0]));
    expect(plan.baselineHash).to.equal(baselineSnapshot.promptHash);
    expect(plan.candidateHash).to.equal(sha256Hex('candidate prompt text'));
    expect(plan.deploymentName).to.equal('gpt-4.1');
    expect(plan.apiVersion).to.equal('2024-01-01');
    expect(plan.clippedChars).to.equal(MAX_INPUT_CHARS);
    expect(plan.settings).to.deep.equal(GENERATION_SETTINGS);
    expect(plan.minimumConfidence).to.equal(MINIMUM_CONFIDENCE);
    expect(plan.invokeTimeoutMs).to.equal(INVOKE_TIMEOUT_MS);
    expect(plan.status).to.equal('planned');
    expect(plan).to.not.have.property('text');
    expect(JSON.stringify(plan)).to.not.include('x'.repeat(50));
  });
});

// --- I2: evaluated-manifest identity (annotation-insensitive) -------------
describe('I2: inputHash/manifestHash identity (annotation-insensitive, text/caseId-sensitive)', () => {
  it('is identical for the same caseId+text regardless of annotation fields', () => {
    const a = makeRow({
      caseId: 'c1', text: 'hello', goldIntent: null, rule: null,
    });
    const b = makeRow({
      caseId: 'c1', text: 'hello', goldIntent: 'Task', rule: RULE.EXPLANATION, calibrationSet: true,
    });
    expect(computeInputHash(a)).to.equal(computeInputHash(b));
  });

  it('differs when the text changes for the same caseId', () => {
    const a = makeRow({ caseId: 'c1', text: 'hello' });
    const b = makeRow({ caseId: 'c1', text: 'hello there' });
    expect(computeInputHash(a)).to.not.equal(computeInputHash(b));
  });

  it('computeManifestIdentity is order-independent and changes only on identity (not annotation) drift', () => {
    const rows = [makeRow({ caseId: 'a', text: 'one' }), makeRow({ caseId: 'b', text: 'two' })];
    const shuffled = [rows[1], rows[0]];
    expect(computeManifestIdentity(rows)).to.equal(computeManifestIdentity(shuffled));

    const annotated = [
      makeRow({ caseId: 'a', text: 'one', goldIntent: 'Task' }),
      makeRow({ caseId: 'b', text: 'two', calibrationSet: true }),
    ];
    expect(computeManifestIdentity(rows)).to.equal(computeManifestIdentity(annotated));

    const textChanged = [makeRow({ caseId: 'a', text: 'ONE CHANGED' }), rows[1]];
    expect(computeManifestIdentity(rows)).to.not.equal(computeManifestIdentity(textChanged));
  });

  it('N1: computeManifestAnnotationHash is a SEPARATE fingerprint that DOES change on an annotation-only edit', () => {
    const rows = [makeRow({ caseId: 'a', text: 'one' }), makeRow({ caseId: 'b', text: 'two' })];
    const annotated = [
      makeRow({ caseId: 'a', text: 'one', goldIntent: 'Task' }),
      rows[1],
    ];
    // The inference-input identity is unaffected by the annotation...
    expect(computeManifestIdentity(rows)).to.equal(computeManifestIdentity(annotated));
    // ...but the reproducibility/annotation hash IS, by design, order-independently.
    const rowsHash = computeManifestAnnotationHash(rows);
    expect(rowsHash).to.not.equal(computeManifestAnnotationHash(annotated));
    expect(rowsHash).to.equal(computeManifestAnnotationHash([rows[1], rows[0]]));
  });
});

describe('serenity-intent-eval: injectable/mocked prediction execution', () => {
  it('records the raw model decision, confidence, tokens, char lengths and latency (never a real model call)', async () => {
    const timestamps = [100, 140];
    let tick = 0;
    const now = () => {
      const value = timestamps[tick];
      tick += 1;
      return value;
    };
    const classify = async () => ({
      rawReason: 'ok', rawIntent: 'Commercial', confidence: 0.9, tokens: 42,
    });
    const row = makeRow({ caseId: 'c1', storedIntent: 'Task', text: 'hi' });
    const [result] = await runPredictions([row], 'candidate', { classify, now });
    expect(result).to.deep.equal({
      caseId: 'c1',
      variant: 'candidate',
      inputHash: computeInputHash(row),
      inputChars: 2,
      clippedChars: 2,
      rawReason: 'ok',
      rawIntent: 'Commercial',
      confidence: 0.9,
      tokens: 42,
      latencyMs: 40,
      timeoutObservable: true,
      fallback: false,
      failureDetail: null,
    });
  });

  it('keeps a null raw result and its raw failure reason distinct from the effective outcome', async () => {
    const classify = async () => ({ rawReason: 'low_confidence', rawIntent: null, confidence: 0.2 });
    const row = makeRow({
      caseId: 'c2', callerContext: 'create', storedIntent: 'Informational',
    });
    const [result] = await runPredictions([row], 'baseline', { classify, now: () => 0 });
    expect(result.rawReason).to.equal('low_confidence');
    expect(result.rawIntent).to.equal(null);
    expect(result.fallback).to.equal(true);
  });

  it('records a sanitized failure detail (not a raw error message) and "unresolved" when no reason is given', async () => {
    const classify = async () => ({ rawIntent: null });
    const row = makeRow({ caseId: 'c4' });
    const [result] = await runPredictions([row], 'candidate', { classify, now: () => 0 });
    expect(result.rawReason).to.equal('unresolved');
  });

  it('a live-adapter-style outcome (no explicit reason) defaults timeoutObservable to true unless told otherwise', async () => {
    const classify = async () => ({ rawReason: 'unresolved', rawIntent: null, timeoutObservable: false });
    const row = makeRow({ caseId: 'c5' });
    const [result] = await runPredictions([row], 'candidate', { classify, now: () => 0 });
    expect(result.timeoutObservable).to.equal(false);
  });
});

// --- N1: fallback/effective outcome is derived at REPORT time, not frozen at predict time ---
describe('N1: computeEffectiveOutcome derives caller fallback from the CURRENT row', () => {
  it('a resolved raw prediction is never a fallback, regardless of caller context', () => {
    const row = makeRow({ callerContext: 'reclassify', storedIntents: ['Task', 'Commercial'] });
    const outcome = computeEffectiveOutcome(row, { rawIntent: 'Navigational' });
    expect(outcome).to.deep.equal({ fallbackKind: 'none', effectiveIntent: 'Navigational', retainedValues: null });
  });

  it('synchronous creation defaults an unresolved result to Informational', () => {
    const row = makeRow({ callerContext: 'create' });
    const outcome = computeEffectiveOutcome(row, { rawIntent: null });
    expect(outcome).to.deep.equal({
      fallbackKind: 'default_informational', effectiveIntent: 'Informational', retainedValues: null,
    });
  });

  it('reclassification retains a single existing stored intent untouched', () => {
    const row = makeRow({ callerContext: 'reclassify', storedIntents: ['Task'] });
    const outcome = computeEffectiveOutcome(row, { rawIntent: null });
    expect(outcome).to.deep.equal({ fallbackKind: 'retained', effectiveIntent: 'Task', retainedValues: ['Task'] });
  });

  it('reclassification with no existing tag never invents one', () => {
    const row = makeRow({ callerContext: 'reclassify', storedIntents: [] });
    const outcome = computeEffectiveOutcome(row, { rawIntent: null });
    expect(outcome).to.deep.equal({ fallbackKind: 'retained', effectiveIntent: null, retainedValues: [] });
  });

  it('reclassification with multiple existing tags never silently flattens them to one', () => {
    const row = makeRow({ callerContext: 'reclassify', storedIntents: ['Task', 'Commercial'] });
    const outcome = computeEffectiveOutcome(row, { rawIntent: null });
    expect(outcome).to.deep.equal({
      fallbackKind: 'retained', effectiveIntent: null, retainedValues: ['Task', 'Commercial'],
    });
  });

  it('a singular storedIntent is treated as one existing tag, never as no tag', () => {
    const row = makeRow({ callerContext: 'reclassify', storedIntent: 'Task', storedIntents: null });
    const outcome = computeEffectiveOutcome(row, { rawIntent: null });
    expect(outcome).to.deep.equal({ fallbackKind: 'retained', effectiveIntent: 'Task', retainedValues: ['Task'] });
  });

  it('re-derives from the CURRENT row even when the raw prediction was recorded earlier (annotation-only edit)', () => {
    const originalRow = makeRow({ callerContext: 'create' });
    const editedRow = { ...originalRow, callerContext: 'reclassify', storedIntents: ['Commercial'] };
    const prediction = { rawIntent: null };
    expect(computeEffectiveOutcome(originalRow, prediction).effectiveIntent).to.equal('Informational');
    expect(computeEffectiveOutcome(editedRow, prediction).effectiveIntent).to.equal('Commercial');
  });
});

describe('N1: canonicalStoredIntents / storedIntent-storedIntents consistency', () => {
  it('a singular storedIntent with no storedIntents derives a one-element canonical set', () => {
    expect(canonicalStoredIntents(makeRow({ storedIntent: 'Task', storedIntents: null }))).to.deep.equal(['Task']);
  });

  it('no stored value at all derives an empty canonical set', () => {
    const row = makeRow({ storedIntent: null, storedIntents: null });
    expect(canonicalStoredIntents(row)).to.deep.equal([]);
  });

  it('storedIntents is canonical when present, even as an empty or multi-value set', () => {
    const noTags = makeRow({ storedIntent: null, storedIntents: [] });
    expect(canonicalStoredIntents(noTags)).to.deep.equal([]);
    expect(canonicalStoredIntents(makeRow({
      storedIntent: null, storedIntents: ['Task', 'Commercial'],
    }))).to.deep.equal(['Task', 'Commercial']);
  });

  it('rejects a singular storedIntent that conflicts with storedIntents', () => {
    const errors = validateRow(makeRow({ storedIntent: 'Task', storedIntents: ['Commercial'] }));
    expect(errors).to.include('storedIntent and storedIntents are inconsistent');
  });

  it('accepts a singular storedIntent that agrees with a one-element storedIntents', () => {
    expect(validateRow(makeRow({ storedIntent: 'Task', storedIntents: ['Task'] }))).to.deep.equal([]);
  });
});

describe('N1: fallback-effect aggregation (derived from current rows, not frozen predictions)', () => {
  it('counts none/retained/default_informational fallback kinds separately', () => {
    const rows = [
      makeRow({ caseId: 'a', callerContext: 'create' }),
      makeRow({ caseId: 'b', callerContext: 'reclassify', storedIntents: ['Task'] }),
      makeRow({ caseId: 'c', callerContext: 'reclassify', storedIntents: ['Task'] }),
      makeRow({ caseId: 'd', callerContext: 'create' }),
    ];
    const predictions = [
      { caseId: 'a', rawIntent: 'Task' },
      { caseId: 'b', rawIntent: null },
      { caseId: 'c', rawIntent: null },
      { caseId: 'd', rawIntent: null },
    ];
    expect(computeFallbackStats(rows, predictions)).to.deep.equal({
      none: 1, retained: 2, default_informational: 1, total: 4,
    });
  });

  it('reflects an annotation-only edit to callerContext/storedIntents without re-predicting', () => {
    const predictedRow = makeRow({ caseId: 'a', callerContext: 'create' });
    const editedRow = { ...predictedRow, callerContext: 'reclassify', storedIntents: ['Task'] };
    const predictions = [{ caseId: 'a', rawIntent: null }];
    expect(computeFallbackStats([predictedRow], predictions).default_informational).to.equal(1);
    expect(computeFallbackStats([editedRow], predictions).retained).to.equal(1);
  });
});

describe('serenity-intent-eval: metric denominators', () => {
  describe('provider Commercial recall', () => {
    it('covers only self-directed naming/listing/identification cases, excluding personal recommend-for-me', () => {
      const rows = [
        makeRow({ caseId: 'p1', rule: RULE.PROVIDER_SELF_DIRECTED }),
        makeRow({ caseId: 'p2', rule: RULE.PROVIDER_SELF_DIRECTED }),
        makeRow({ caseId: 'p3', rule: RULE.PROVIDER_PERSONAL_RECOMMEND }),
      ];
      const predictions = [
        { caseId: 'p1', rawIntent: 'Commercial' },
        { caseId: 'p2', rawIntent: 'Task' },
        { caseId: 'p3', rawIntent: 'Commercial' },
      ];
      const recall = computeProviderCommercialRecall(rows, predictions);
      expect(recall).to.deep.equal({
        status: 'evaluated', numerator: 1, denominator: 2, value: 0.5,
      });
    });

    it('counts an unresolved (null) prediction against recall rather than excluding it', () => {
      const rows = [makeRow({ caseId: 'p1', rule: RULE.PROVIDER_SELF_DIRECTED })];
      const predictions = [{ caseId: 'p1', rawIntent: null }];
      expect(computeProviderCommercialRecall(rows, predictions).value).to.equal(0);
    });

    it('is not_evaluated, never a pass, when no annotated provider cases exist', () => {
      const rows = [makeRow({ caseId: 'x', rule: null })];
      expect(computeProviderCommercialRecall(rows, [])).to.deep.equal({
        status: 'not_evaluated', numerator: 0, denominator: 0, value: null,
      });
    });
  });

  describe('expert-grounded Informational precision (I6)', () => {
    it('uses only expert-goldSource predicted-Informational cases, never stored labels as gold', () => {
      const rows = [
        makeRow({
          caseId: 'i1', goldSource: 'expert', goldIntent: 'Informational',
        }),
        makeRow({
          caseId: 'i2', goldSource: 'expert', goldIntent: 'Task',
        }),
        makeRow({
          caseId: 'i3', storedSource: 'config', goldSource: null, goldIntent: 'Informational',
        }),
      ];
      const predictions = [
        { caseId: 'i1', rawIntent: 'Informational' },
        { caseId: 'i2', rawIntent: 'Informational' },
        { caseId: 'i3', rawIntent: 'Informational' },
      ];
      const precision = computeInformationalPrecision(rows, predictions);
      expect(precision).to.deep.equal({
        status: 'evaluated', numerator: 1, denominator: 2, value: 0.5,
      });
    });

    it('treats an expert row with missing gold as not evaluated, never as an incorrect prediction', () => {
      const rows = [makeRow({ caseId: 'i4', goldSource: 'expert', goldIntent: null })];
      const predictions = [{ caseId: 'i4', rawIntent: 'Informational' }];
      expect(computeInformationalPrecision(rows, predictions)).to.deep.equal({
        status: 'not_evaluated', numerator: 0, denominator: 0, value: null,
      });
    });

    it('is not_evaluated, never a pass, when there is no eligible denominator', () => {
      const rows = [makeRow({
        caseId: 'x', storedSource: 'config', goldSource: null, goldIntent: 'Informational',
      })];
      const predictions = [{ caseId: 'x', rawIntent: 'Informational' }];
      expect(computeInformationalPrecision(rows, predictions)).to.deep.equal({
        status: 'not_evaluated', numerator: 0, denominator: 0, value: null,
      });
    });

    it('does not infer provenance from storedSource=config alone', () => {
      const rows = [makeRow({
        caseId: 'y', storedSource: 'config', goldSource: null, goldIntent: null,
      })];
      const predictions = [{ caseId: 'y', rawIntent: 'Informational' }];
      expect(computeInformationalPrecision(rows, predictions).status).to.equal('not_evaluated');
    });
  });

  describe('template consistency', () => {
    it('divides the summed modal VALID count by all group rows, excluding nulls from the mode', () => {
      const rows = [
        makeRow({ caseId: 't1', templateGroup: 'g1' }),
        makeRow({ caseId: 't2', templateGroup: 'g1' }),
        makeRow({ caseId: 't3', templateGroup: 'g1' }),
      ];
      const predictions = [
        { caseId: 't1', rawIntent: null },
        { caseId: 't2', rawIntent: 'Task' },
        { caseId: 't3', rawIntent: 'Task' },
      ];
      expect(computeTemplateConsistency(rows, predictions)).to.deep.equal({
        status: 'evaluated',
        numerator: 2,
        denominator: 3,
        value: 2 / 3,
        supportedGroupCount: 1,
        excludedSingletonRows: 0,
      });
    });

    it('never lets an all-null group inflate the modal count', () => {
      const rows = [
        makeRow({ caseId: 't1', templateGroup: 'g2' }),
        makeRow({ caseId: 't2', templateGroup: 'g2' }),
      ];
      const predictions = [
        { caseId: 't1', rawIntent: null },
        { caseId: 't2', rawIntent: null },
      ];
      expect(computeTemplateConsistency(rows, predictions)).to.deep.equal({
        status: 'evaluated',
        numerator: 0,
        denominator: 2,
        value: 0,
        supportedGroupCount: 1,
        excludedSingletonRows: 0,
      });
    });

    it('excludes boundary contrast pairs from template-group aggregation entirely', () => {
      const rows = [
        makeRow({
          caseId: 'b1', templateGroup: null, pairId: 'pair-1',
        }),
        makeRow({
          caseId: 'b2', templateGroup: null, pairId: 'pair-1',
        }),
      ];
      const predictions = [
        { caseId: 'b1', rawIntent: 'Task' },
        { caseId: 'b2', rawIntent: 'Commercial' },
      ];
      expect(computeTemplateConsistency(rows, predictions)).to.deep.equal({
        status: 'not_evaluated',
        numerator: 0,
        denominator: 0,
        value: null,
        supportedGroupCount: 0,
        excludedSingletonRows: 0,
      });
    });

    it('is not_evaluated when the manifest defines no template groups', () => {
      expect(computeTemplateConsistency([makeRow()], [])).to.deep.equal({
        status: 'not_evaluated',
        numerator: 0,
        denominator: 0,
        value: null,
        supportedGroupCount: 0,
        excludedSingletonRows: 0,
      });
    });

    it('I-1(b): is not_evaluated, never a pass, when every predefined group is a singleton', () => {
      const rows = ['s1', 's2', 's3'].map((caseId) => makeRow({ caseId, templateGroup: `only-${caseId}` }));
      const predictions = rows.map((row) => ({ caseId: row.caseId, rawIntent: 'Task' }));
      expect(computeTemplateConsistency(rows, predictions)).to.deep.equal({
        status: 'not_evaluated',
        numerator: 0,
        denominator: 0,
        value: null,
        supportedGroupCount: 0,
        excludedSingletonRows: 3,
      });
    });

    it('I-1(b): scores only groups with at least two rows and records the excluded singleton rows', () => {
      const rows = [
        makeRow({ caseId: 'g1', templateGroup: 'shared' }),
        makeRow({ caseId: 'g2', templateGroup: 'shared' }),
        makeRow({ caseId: 'g3', templateGroup: 'shared' }),
        makeRow({ caseId: 's1', templateGroup: 'only-s1' }),
        makeRow({ caseId: 's2', templateGroup: 'only-s2' }),
      ];
      const predictions = [
        { caseId: 'g1', rawIntent: 'Task' },
        { caseId: 'g2', rawIntent: 'Task' },
        { caseId: 'g3', rawIntent: 'Commercial' },
        { caseId: 's1', rawIntent: 'Informational' },
        { caseId: 's2', rawIntent: 'Navigational' },
      ];
      expect(computeTemplateConsistency(rows, predictions)).to.deep.equal({
        status: 'evaluated',
        numerator: 2,
        denominator: 3,
        value: 2 / 3,
        supportedGroupCount: 1,
        excludedSingletonRows: 2,
      });
    });
  });
});

// --- I3: runtime-budget reporting cannot present unmeasurable values as measured
describe('I3: runtime-budget reporting (latency/timeout/token availability)', () => {
  it('reports nearest-rank p50/p95 (not max-skewed) and fallback counts, inventing no SLA', () => {
    const predictions = [
      {
        caseId: 'a', rawReason: 'ok', rawIntent: 'Task', fallback: false, latencyMs: 100,
      },
      {
        caseId: 'c', rawReason: 'ok', rawIntent: 'Commercial', fallback: false, latencyMs: 200,
      },
      {
        caseId: 'b', rawReason: 'timeout', rawIntent: null, fallback: true, latencyMs: 3000,
      },
    ];
    const stats = computeLatencyStats(predictions);
    expect(stats.count).to.equal(3);
    expect(stats.p50).to.equal(200);
    expect(stats.p95).to.equal(3000);
    expect(stats.fallbacks).to.equal(1);
  });

  it('nearest-rank p50 for exactly two samples is not always the maximum (M8)', () => {
    const stats = computeLatencyStats([
      { caseId: 'a', latencyMs: 100 }, { caseId: 'b', latencyMs: 3000 },
    ]);
    expect(stats.p50).to.equal(100);
  });

  it('distinguishes an exactly-observed timeout from a latency-inferred one, and never fabricates zero', () => {
    const predictions = [
      {
        caseId: 'a', rawReason: 'timeout', rawIntent: null, latencyMs: 3000,
      },
      {
        caseId: 'b', rawReason: 'unresolved', rawIntent: null, latencyMs: INVOKE_TIMEOUT_MS + 50,
      },
      {
        caseId: 'c', rawReason: 'ok', rawIntent: 'Task', latencyMs: 50,
      },
    ];
    const stats = computeLatencyStats(predictions);
    expect(stats.timeoutsObserved).to.equal(1);
    expect(stats.timeoutsInferred).to.equal(1);
  });

  it('reports token availability honestly instead of fabricating a zero/null average', () => {
    const noTokens = computeLatencyStats([{ caseId: 'a', latencyMs: 10, tokens: null }]);
    expect(noTokens.tokens).to.deep.equal({ available: false, mean: null });

    const withTokens = computeLatencyStats([
      { caseId: 'a', latencyMs: 10, tokens: 40 }, { caseId: 'b', latencyMs: 10, tokens: 60 },
    ]);
    expect(withTokens.tokens).to.deep.equal({ available: true, mean: 50 });
  });

  it('reports timeoutsObserved as null (unavailable), never zero, when nothing in the batch could observe it', () => {
    const stats = computeLatencyStats([
      {
        caseId: 'a', rawReason: 'unresolved', rawIntent: null, latencyMs: 10, timeoutObservable: false,
      },
      {
        caseId: 'b', rawReason: 'ok', rawIntent: 'Task', latencyMs: 10, timeoutObservable: false,
      },
    ]);
    expect(stats.timeoutsObserved).to.equal(null);
  });

  it('reports an exact timeoutsObserved count among only the records that could observe it', () => {
    const stats = computeLatencyStats([
      {
        caseId: 'a', rawReason: 'timeout', rawIntent: null, latencyMs: 10, timeoutObservable: true,
      },
      {
        caseId: 'b', rawReason: 'unresolved', rawIntent: null, latencyMs: 10, timeoutObservable: false,
      },
    ]);
    expect(stats.timeoutsObserved).to.equal(1);
  });

  it('tests the REAL live-adapter contract (injected taxonomy, no network): timeouts collapse to unavailable, never zero', async () => {
    const taxonomy = makeCandidateTaxonomy('candidate text', () => async () => null);
    const spec = taxonomy.SERENITY_INTENT_CATEGORY_SPEC;
    const classify = makeLiveClassify({ env: {} }, spec, taxonomy);
    const rows = [makeRow({ caseId: 'c1' }), makeRow({ caseId: 'c2' })];
    const timestamps = [
      0, INVOKE_TIMEOUT_MS + 10, INVOKE_TIMEOUT_MS + 10, 2 * INVOKE_TIMEOUT_MS + 20,
    ];
    let tick = 0;
    const now = () => {
      const value = timestamps[tick];
      tick += 1;
      return value;
    };
    const predictions = await runPredictions(rows, 'candidate', { classify, now });
    expect(predictions.every((p) => p.timeoutObservable === false)).to.equal(true);
    const stats = computeLatencyStats(predictions);
    expect(stats.timeoutsObserved).to.equal(null);
    expect(stats.timeoutsInferred).to.equal(2);
  });

  it('reports input/clipped character aggregates, including how many were actually clipped', () => {
    const stats = computeLatencyStats([
      {
        caseId: 'a', latencyMs: 1, inputChars: 10, clippedChars: 10,
      },
      {
        caseId: 'b', latencyMs: 1, inputChars: 3000, clippedChars: MAX_INPUT_CHARS,
      },
    ]);
    expect(stats.inputChars).to.deep.equal({ mean: 1505, max: 3000 });
    expect(stats.clippedChars.clippedCount).to.equal(1);
  });

  it('computes candidate-minus-baseline deltas for p50/p95/inferred-timeouts/system-prompt chars', () => {
    const delta = computeBudgetDelta(
      { p50: 100, p95: 200, timeoutsInferred: 1 },
      { p50: 150, p95: 180, timeoutsInferred: 3 },
      { baseline: 500, candidate: 480 },
    );
    expect(delta).to.deep.equal({
      p50Delta: 50, p95Delta: -20, timeoutsInferredDelta: 2, systemPromptCharsDelta: -20,
    });
  });

  it('a budget delta is null, not NaN, when a side is unavailable', () => {
    const delta = computeBudgetDelta({ p50: null }, { p50: 150 }, null);
    expect(delta.p50Delta).to.equal(null);
    expect(delta.systemPromptCharsDelta).to.equal(null);
  });
});

// --- I7: calibration adjudication ---
describe('I7: 60-case calibration adjudication', () => {
  it('lists unexplained calibration changes and excludes adjudicated or non-calibration rows', () => {
    const rows = [
      makeRow({ caseId: 'cal-1', calibrationSet: true, adjudication: null }),
      makeRow({ caseId: 'cal-2', calibrationSet: true, adjudication: 'reviewed: intentional retune' }),
      makeRow({ caseId: 'cal-3', calibrationSet: false }),
    ];
    const baselinePredictions = [
      { caseId: 'cal-1', rawIntent: 'Task' },
      { caseId: 'cal-2', rawIntent: 'Task' },
      { caseId: 'cal-3', rawIntent: 'Task' },
    ];
    const candidatePredictions = [
      { caseId: 'cal-1', rawIntent: 'Commercial' },
      { caseId: 'cal-2', rawIntent: 'Commercial' },
      { caseId: 'cal-3', rawIntent: 'Commercial' },
    ];
    const result = computeCalibrationChanges(rows, baselinePredictions, candidatePredictions);
    expect(result.changedCaseIds).to.have.members(['cal-1', 'cal-2']);
    expect(result.unexplainedCaseIds).to.deep.equal(['cal-1']);
    expect(result.unexplainedCount).to.equal(1);
  });

  it('reports zero unexplained changes when nothing in the calibration set moved', () => {
    const rows = [makeRow({ caseId: 'cal-1', calibrationSet: true })];
    const preds = [{ caseId: 'cal-1', rawIntent: 'Task' }];
    expect(computeCalibrationChanges(rows, preds, preds).unexplainedCount).to.equal(0);
  });
});

describe('serenity-intent-eval: transition reporting', () => {
  it('groups stored -> current -> candidate transitions per library, language, industry and in aggregate', () => {
    const rows = [
      makeRow({
        caseId: 'c1', libraryId: 'lib-a', language: 'en', industry: 'finance', storedIntent: 'Task',
      }),
      makeRow({
        caseId: 'c2', libraryId: 'lib-b', language: 'pt', industry: 'retail', storedIntent: 'Task',
      }),
    ];
    const predictionsByVariant = {
      baseline: [{ caseId: 'c1', rawIntent: 'Task' }, { caseId: 'c2', rawIntent: 'Task' }],
      candidate: [{ caseId: 'c1', rawIntent: 'Commercial' }, { caseId: 'c2', rawIntent: 'Task' }],
    };
    const transitions = computeTransitions(rows, predictionsByVariant);
    expect(transitions.aggregate.total).to.equal(2);
    expect(transitions.aggregate.transitions['Task->Task->Commercial']).to.equal(1);
    expect(transitions.aggregate.transitions['Task->Task->Task']).to.equal(1);
    expect(transitions.breakdown.libraryId['lib-a'].transitions['Task->Task->Commercial']).to.equal(1);
    expect(transitions.breakdown.language.pt.transitions['Task->Task->Task']).to.equal(1);
    expect(transitions.breakdown.industry.finance.total).to.equal(1);
  });
});

// --- I1: card-effect replay must score actual PREDICTIONS, never claim a false ok ---
describe('I1: card-effect replay scores predictions in the scorer\'s real input shape', () => {
  let dir;
  let scorerFile;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'serenity-eval-card-effect-'));
    scorerFile = join(dir, 'scorer.mjs');
    writeFileSync(scorerFile, `
      export function buildTopicRows(rows) {
        const byTopic = new Map();
        for (const row of rows) {
          if (!byTopic.has(row.prompt_topic)) {
            byTopic.set(row.prompt_topic, { topic: row.prompt_topic, counts: {} });
          }
          const entry = byTopic.get(row.prompt_topic);
          if (row.userIntent) entry.counts[row.userIntent] = (entry.counts[row.userIntent] ?? 0) + 1;
        }
        return [...byTopic.values()];
      }
      export function computeTopicAlignment(rows) {
        const topics = rows
          .filter((r) => Object.keys(r.counts).length > 0)
          .map((r) => ({
            topic: r.topic,
            dominant: Object.entries(r.counts).sort((a, b) => b[1] - a[1])[0][0],
          }));
        return { topics, total: topics.length };
      }
    `);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('is blocked when no scorer path is configured', async () => {
    const result = await replayCardEffect(undefined, [], {});
    expect(result.status).to.equal('blocked');
    expect(result.reason).to.match(/not configured/);
  });

  it('is honestly blocked when manifest rows lack topic/primaryIntent metadata, even with a working scorer', async () => {
    const rows = [makeRow({ caseId: 'c1' })];
    const result = await replayCardEffect(scorerFile, rows, {});
    expect(result.status).to.equal('blocked');
    expect(result.reason).to.match(/lack topic\/primaryIntent/);
  });

  it('is blocked when the scorer path does not exist', async () => {
    const rows = [makeRow({ caseId: 'c1', topic: 'returns-secret-topic', primaryIntent: 'Informational' })];
    const result = await replayCardEffect(join(dir, 'missing.mjs'), rows, {});
    expect(result.status).to.equal('blocked');
    expect(result.reason).to.match(/not readable/);
  });

  it('is blocked for an unsupported module type but still records the scorer content hash', async () => {
    const rows = [makeRow({ caseId: 'c1', topic: 'returns-secret-topic', primaryIntent: 'Informational' })];
    const tsFile = join(dir, 'srTopicIntentAlignment.ts');
    const source = 'export function computeTopicAlignment() { return null }\n';
    writeFileSync(tsFile, source);
    const result = await replayCardEffect(tsFile, rows, {});
    expect(result.status).to.equal('blocked');
    expect(result.reason).to.match(/unsupported module type/);
    expect(result.scorerContentHash).to.equal(sha256Hex(source));
  });

  it('is blocked when the module is importable but missing the expected exports', async () => {
    const rows = [makeRow({ caseId: 'c1', topic: 'returns-secret-topic', primaryIntent: 'Informational' })];
    const file = join(dir, 'incomplete.mjs');
    writeFileSync(file, 'export function somethingElse() { return 1 }\n');
    const result = await replayCardEffect(file, rows, {});
    expect(result.status).to.equal('blocked');
    expect(result.reason).to.match(/missing expected exports/);
  });

  it('replays each variant\'s own predictions through the real scorer and never claims ok on an empty result', async () => {
    const rows = [
      makeRow({
        caseId: 'c1', topic: 'returns-secret-topic', primaryIntent: 'Informational',
      }),
      makeRow({
        caseId: 'c2', topic: 'returns-secret-topic', primaryIntent: 'Informational',
      }),
      makeRow({
        caseId: 'c3', topic: 'returns-secret-topic', primaryIntent: 'Informational',
      }),
    ];
    const predictionsByVariant = {
      baseline: [
        { caseId: 'c1', rawIntent: 'Commercial' }, { caseId: 'c2', rawIntent: 'Commercial' }, { caseId: 'c3', rawIntent: 'Commercial' },
      ],
      candidate: [
        { caseId: 'c1', rawIntent: 'Task' }, { caseId: 'c2', rawIntent: 'Commercial' }, { caseId: 'c3', rawIntent: 'Commercial' },
      ],
    };
    const result = await replayCardEffect(scorerFile, rows, predictionsByVariant);
    expect(result.status).to.equal('ok');
    expect(result.stats.baseline.topics[0].dominant).to.equal('Commercial');
    expect(result.stats.candidate.topics[0].dominant).to.equal('Commercial');
    expect(JSON.stringify(result)).to.not.include('returns-secret-topic');
  });

  it('is blocked (not a false ok) when a variant produces zero scorable topics', async () => {
    const rows = [makeRow({
      caseId: 'c1', topic: 't', primaryIntent: 'Informational', callerContext: 'reclassify',
    })];
    const predictionsByVariant = { baseline: [{ caseId: 'c1', rawIntent: null }], candidate: [{ caseId: 'c1', rawIntent: null }] };
    const result = await replayCardEffect(scorerFile, rows, predictionsByVariant);
    expect(result.status).to.equal('blocked');
    expect(result.reason).to.match(/no scorable topics/);
  });

  it('scores an unresolved prediction as the caller fallback, not as a missing intent', async () => {
    const rows = [
      makeRow({ caseId: 'c1', topic: 't-create', primaryIntent: 'Informational' }),
      makeRow({
        caseId: 'c2', topic: 't-kept', primaryIntent: 'Informational', callerContext: 'reclassify', storedIntent: 'Commercial',
      }),
    ];
    const unresolved = [{ caseId: 'c1', rawIntent: null }, { caseId: 'c2', rawIntent: null }];
    const byVariant = { baseline: unresolved, candidate: unresolved };
    const result = await replayCardEffect(scorerFile, rows, byVariant);
    expect(result.status).to.equal('ok');
    expect(result.stats.candidate.topics.map(({ dominant }) => dominant))
      .to.have.members(['Informational', 'Commercial']);
  });

  it('is blocked when an unresolved reclassify keeps several stored intents', async () => {
    const rows = [makeRow({
      caseId: 'c1', topic: 't', primaryIntent: 'Informational', callerContext: 'reclassify', storedIntents: ['Commercial', 'Task'],
    })];
    const unresolved = [{ caseId: 'c1', rawIntent: null }];
    const byVariant = { baseline: unresolved, candidate: unresolved };
    const result = await replayCardEffect(scorerFile, rows, byVariant);
    expect(result.status).to.equal('blocked');
    expect(result.reason).to.match(/several retained intents/);
  });

  it('I-1(d): records the operator-attested scorer source path and revision beside the compiled content hash', async () => {
    const rows = [makeRow({ caseId: 'c1', topic: 't', primaryIntent: 'Informational' })];
    const predictionsByVariant = {
      baseline: [{ caseId: 'c1', rawIntent: 'Task' }], candidate: [{ caseId: 'c1', rawIntent: 'Task' }],
    };
    const result = await replayCardEffect(scorerFile, rows, predictionsByVariant, {
      sourcePath: SCORER_PROVENANCE['card-effect-source-path'],
      sourceRevision: SCORER_PROVENANCE['card-effect-source-revision'],
    });
    expect(result.status).to.equal('ok');
    expect(result).to.deep.include({
      sourcePath: SCORER_PROVENANCE['card-effect-source-path'],
      sourceRevision: SCORER_PROVENANCE['card-effect-source-revision'],
      scorerContentHash: sha256Hex(readFileSync(scorerFile, 'utf8')),
    });
  });

  it('I-1(d): records missing provenance as null rather than inventing it', async () => {
    const rows = [makeRow({ caseId: 'c1', topic: 't', primaryIntent: 'Informational' })];
    const predictionsByVariant = {
      baseline: [{ caseId: 'c1', rawIntent: 'Task' }], candidate: [{ caseId: 'c1', rawIntent: 'Task' }],
    };
    const result = await replayCardEffect(scorerFile, rows, predictionsByVariant);
    expect(result.status).to.equal('ok');
    expect(result).to.deep.include({ sourcePath: null, sourceRevision: null });
  });
});

// --- I2: unified live-predict artifact validated end-to-end at report time ---
describe('I2: predict -> report handoff (identity-bound predictions artifact)', () => {
  const rows = [
    makeRow({
      caseId: 'c1', text: 'case one text', libraryId: 'lib-a', language: 'en', industry: 'finance',
    }),
    makeRow({
      caseId: 'c2', text: 'case two text', libraryId: 'lib-a', language: 'en', industry: 'finance',
    }),
  ];

  function makeArtifact(overrides = {}) {
    const predictionRow = (variant, row, rawIntent) => ({
      caseId: row.caseId,
      variant,
      inputHash: computeInputHash(row),
      rawReason: 'ok',
      rawIntent,
      confidence: 0.9,
      tokens: null,
      latencyMs: 10,
      fallback: false,
      fallbackKind: 'none',
      retainedValues: null,
      effectiveIntent: rawIntent,
      failureDetail: null,
    });
    return {
      mode: 'live',
      manifestHash: computeManifestIdentity(rows),
      baselineHash: 'b'.repeat(64),
      candidateHash: 'c'.repeat(64),
      deploymentName: 'gpt-4.1',
      apiVersion: '2024-01-01',
      settings: GENERATION_SETTINGS,
      minimumConfidence: MINIMUM_CONFIDENCE,
      invokeTimeoutMs: INVOKE_TIMEOUT_MS,
      systemPromptChars: { baseline: 100, candidate: 102 },
      baseline: rows.map((row) => predictionRow('baseline', row, 'Task')),
      candidate: rows.map((row) => predictionRow('candidate', row, 'Commercial')),
      ...overrides,
    };
  }

  it('loads a well-formed artifact whose manifestHash matches the current manifest', () => {
    const { header, baseline, candidate } = loadPredictionsArtifact(makeArtifact(), rows);
    expect(header.manifestHash).to.equal(computeManifestIdentity(rows));
    expect(baseline).to.have.lengthOf(2);
    expect(candidate).to.have.lengthOf(2);
  });

  it('does NOT require re-prediction when only an annotation (e.g. goldIntent) was added after predicting', () => {
    const annotatedRows = [
      { ...rows[0], goldIntent: 'Task', goldSource: 'expert' },
      rows[1],
    ];
    expect(() => loadPredictionsArtifact(makeArtifact(), annotatedRows)).to.not.throw();
  });

  it('refuses when the manifest text/caseId identity changed since prediction', () => {
    const changedRows = [{ ...rows[0], text: 'a completely different prompt' }, rows[1]];
    expect(() => loadPredictionsArtifact(makeArtifact(), changedRows))
      .to.throw(EvalError, /no longer matches/);
  });

  it('refuses a duplicate caseId within one variant array', () => {
    const artifact = makeArtifact();
    artifact.baseline.push({ ...artifact.baseline[0] });
    expect(() => loadPredictionsArtifact(artifact, rows)).to.throw(EvalError, /duplicate caseId/);
  });

  it('refuses when a manifest caseId has no corresponding prediction', () => {
    const artifact = makeArtifact();
    artifact.baseline = artifact.baseline.slice(0, 1);
    expect(() => loadPredictionsArtifact(artifact, rows)).to.throw(EvalError, /does not cover exactly/);
  });

  it('refuses a non-canonical rawIntent value', () => {
    const artifact = makeArtifact();
    artifact.candidate[0].rawIntent = 'Other';
    expect(() => loadPredictionsArtifact(artifact, rows)).to.throw(EvalError, /non-canonical rawIntent/);
  });

  it('refuses a variant-array entry whose own variant field does not match its array', () => {
    const artifact = makeArtifact();
    artifact.baseline[0].variant = 'candidate';
    expect(() => loadPredictionsArtifact(artifact, rows)).to.throw(EvalError, /variant "candidate"/);
  });

  it('refuses settings that diverged from the approved contract', () => {
    const artifact = makeArtifact({ settings: { ...GENERATION_SETTINGS, maxTokens: 1 } });
    expect(() => loadPredictionsArtifact(artifact, rows)).to.throw(EvalError, /settings diverged/);
  });
});

describe('serenity-intent-eval: card-effect replay / private artifact permissions', () => {
  let dir;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'serenity-eval-artifacts-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes the containing directory 0700 and the artifact file 0600', () => {
    const target = join(dir, 'nested', 'report.json');
    const written = writePrivateArtifact(join(dir, 'nested'), 'report.json', { ok: true });
    expect(written).to.equal(target);
    expect(statSync(join(dir, 'nested')).mode % 0o1000).to.equal(0o700);
    expect(statSync(target).mode % 0o1000).to.equal(0o600);
    expect(JSON.parse(readFileSync(target, 'utf8'))).to.deep.equal({ ok: true });
  });

  it('refuses a relative artifact directory', () => {
    expect(() => writePrivateArtifact('relative/dir', 'report.json', {})).to.throw(EvalError, /absolute/);
  });

  it('refuses to write through a symlinked artifact path', () => {
    const real = join(dir, 'real.json');
    writeFileSync(real, '{}');
    const link = join(dir, 'link.json');
    symlinkSync(real, link);
    expect(() => writePrivateArtifact(dir, 'link.json', { ok: true })).to.throw(EvalError, /symlink/);
  });

  // --- I8 ---
  describe('I8: private-artifact writer hardening', () => {
    it('rejects a dangling symlink (target missing) before writing, instead of writing through it', () => {
      const missingTarget = join(dir, 'does-not-exist.json');
      const link = join(dir, 'dangling.json');
      symlinkSync(missingTarget, link);
      expect(() => writePrivateArtifact(dir, 'dangling.json', { ok: true })).to.throw(EvalError, /symlink/);
      expect(existsSync(missingTarget)).to.equal(false);
    });

    it('refuses an existing --out directory that is not already private (0700) and owned, instead of chmod-ing it', () => {
      chmodSync(dir, 0o755);
      expect(() => writePrivateArtifact(dir, 'report.json', {})).to.throw(EvalError, /private/);
      expect(statSync(dir).mode % 0o1000).to.equal(0o755);
    });

    it('refuses a directory inside a Git repository, determined from the nearest EXISTING ancestor, before creating anything', () => {
      // Regression guard for the residual noted in the round-1 re-review:
      // use a throwaway repo under the temp dir, never the real working tree.
      spawnSync('git', ['init', '--quiet', dir]);
      const notYetCreated = join(dir, 'does', 'not', 'exist', 'yet');
      expect(() => preflightPrivateOutput(notYetCreated, 'predict-live.json')).to.throw(EvalError, /Git/);
      expect(existsSync(join(dir, 'does'))).to.equal(false);
    });
  });
});

describe('serenity-intent-eval: CLI option parsing', () => {
  it('requires a recognized subcommand', () => {
    expect(() => parseOptions(['bogus'])).to.throw(EvalError);
  });

  it('requires --manifest and --out for validate, and --out must be absolute', () => {
    expect(() => parseOptions(['validate'])).to.throw(EvalError, /--manifest/);
    expect(() => parseOptions(['validate', '--manifest', 'm.json'])).to.throw(EvalError, /--out/);
    expect(() => parseOptions(['validate', '--manifest', 'm.json', '--out', 'relative/dir']))
      .to.throw(EvalError, /absolute/);
    const { command, values } = parseOptions(['validate', '--manifest', 'm.json', '--out', '/tmp/x']);
    expect(command).to.equal('validate');
    expect(values.manifest).to.equal('m.json');
  });

  it('requires --baseline-snapshot for predict and defaults live flags to false', () => {
    expect(() => parseOptions(['predict', '--manifest', 'm.json', '--out', '/tmp/x']))
      .to.throw(EvalError, /--baseline-snapshot/);
    const { values } = parseOptions([
      'predict', '--manifest', 'm.json', '--out', '/tmp/x', '--baseline-snapshot', 'b.json',
    ]);
    expect(values['confirm-live']).to.equal(false);
    expect(values['operator-approved']).to.equal(false);
  });

  it('requires --predictions for report (I2: single unified artifact, not two files)', () => {
    expect(() => parseOptions(['report', '--manifest', 'm.json', '--out', '/tmp/x']))
      .to.throw(EvalError, /--predictions/);
    const { values } = parseOptions([
      'report', '--manifest', 'm.json', '--out', '/tmp/x', '--predictions', 'p.json',
    ]);
    expect(values.predictions).to.equal('p.json');
  });

  it('I-1(d): accepts the card-effect scorer source path and revision for report', () => {
    const { values } = parseOptions([
      'report', '--manifest', 'm.json', '--out', '/tmp/x', '--predictions', 'p.json',
      '--card-effect-util', '/tmp/scorer.mjs',
      '--card-effect-source-path', SCORER_PROVENANCE['card-effect-source-path'],
      '--card-effect-source-revision', SCORER_PROVENANCE['card-effect-source-revision'],
    ]);
    expect(values['card-effect-source-path']).to.equal(SCORER_PROVENANCE['card-effect-source-path']);
    expect(values['card-effect-source-revision']).to.equal(SCORER_PROVENANCE['card-effect-source-revision']);
  });
});

// --- I5: the report binds schema/coverage/leakage; validate never reads unchecked as clean ---
describe('I5: corpus/leakage gates bind the report and validate output', () => {
  let dir;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'serenity-eval-i5-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const fourWayRows = () => [
    makeRow({
      caseId: '1', libraryId: 'a', language: 'en', industry: 'finance',
    }),
    makeRow({
      caseId: '2', libraryId: 'b', language: 'pt', industry: 'retail',
    }),
    makeRow({
      caseId: '3', libraryId: 'c', language: 'de', industry: 'travel',
    }),
    makeRow({
      caseId: '4', libraryId: 'd', language: 'es', industry: 'health',
    }),
  ];

  it('I-1(a): validate checks leakage against the shipped few-shot examples when no export is supplied', async () => {
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(fourWayRows()));
    const outDir = join(dir, 'out');
    const result = await runValidateCommand({ manifest: manifestPath, out: outDir });
    expect(result.leakage.status).to.equal('checked_clean');
    expect(result.leakage.exampleSet.count).to.equal(SERENITY_INTENT_EXAMPLES.length);
    expect(result.ok).to.equal(true);
  });

  it('validate writes its report with row errors when the manifest holds a null row', async () => {
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify([...fourWayRows(), null]));
    const outDir = join(dir, 'out');
    const result = await runValidateCommand({ manifest: manifestPath, out: outDir });
    expect(result.ok).to.equal(false);
    expect(result.rowErrors.map(({ caseId }) => caseId)).to.deep.equal(['(missing)']);
    const written = JSON.parse(readFileSync(join(outDir, 'validate-report.json'), 'utf8'));
    expect(written.rowErrors).to.have.lengthOf(1);
  });

  it('report refuses a manifest with a non-object row instead of crashing', async () => {
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify([...fourWayRows(), null]));
    let error;
    try {
      await runReportCommand({
        manifest: manifestPath, predictions: join(dir, 'absent.json'), out: join(dir, 'out'),
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).to.not.be.instanceOf(TypeError);
    expect(error?.message).to.match(/row 4 is not an object/);
  });

  it('I-1(a): validate never reads an export that differs from the shipped examples as a clean pass', async () => {
    const manifestPath = join(dir, 'manifest.json');
    const examplesPath = join(dir, 'examples.json');
    writeFileSync(manifestPath, JSON.stringify(fourWayRows()));
    writeFileSync(examplesPath, JSON.stringify([{ text: 'totally unrelated example text' }]));
    const outDir = join(dir, 'out');
    const result = await runValidateCommand({
      manifest: manifestPath, examples: examplesPath, out: outDir,
    });
    expect(result.leakage.status).to.equal('example_set_mismatch');
    expect(result.ok).to.equal(false);
  });

  it('I-1(a): validate fails a manifest that repeats a candidate few-shot example', async () => {
    const rows = fourWayRows();
    rows[0] = { ...rows[0], text: SYNTHETIC_EXAMPLES[1].text };
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(rows));
    const outDir = join(dir, 'out');
    const result = await runValidateCommand(
      { manifest: manifestPath, out: outDir },
      { candidateTaxonomy: makeCandidateTaxonomy() },
    );
    expect(result.leakage.status).to.equal('checked_leaking');
    expect(result.leakage.caseIds).to.deep.equal(['1']);
    expect(result.ok).to.equal(false);
  });

  it('report is ineligible when the corpus fails schema/coverage/leakage gates, even if metrics compute', async () => {
    const twoLanguageRows = [
      makeRow({ caseId: 'r1', language: 'en', industry: 'finance' }),
      makeRow({ caseId: 'r2', language: 'en', industry: 'finance' }),
    ];
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(twoLanguageRows));
    const predictionRow = (variant, row) => ({
      caseId: row.caseId,
      variant,
      inputHash: computeInputHash(row),
      rawReason: 'ok',
      rawIntent: 'Task',
      confidence: 0.9,
      tokens: null,
      latencyMs: 10,
      fallback: false,
      fallbackKind: 'none',
      retainedValues: null,
      effectiveIntent: 'Task',
      failureDetail: null,
    });
    const artifact = {
      mode: 'live',
      manifestHash: computeManifestIdentity(twoLanguageRows),
      baselineHash: 'b'.repeat(64),
      candidateHash: 'c'.repeat(64),
      deploymentName: 'gpt-4.1',
      apiVersion: '2024-01-01',
      settings: GENERATION_SETTINGS,
      minimumConfidence: MINIMUM_CONFIDENCE,
      invokeTimeoutMs: INVOKE_TIMEOUT_MS,
      systemPromptChars: { baseline: 10, candidate: 10 },
      baseline: twoLanguageRows.map((row) => predictionRow('baseline', row)),
      candidate: twoLanguageRows.map((row) => predictionRow('candidate', row)),
    };
    const predictionsPath = join(dir, 'predictions.json');
    writeFileSync(predictionsPath, JSON.stringify(artifact));
    const outDir = join(dir, 'out');
    const result = await runReportCommand({
      manifest: manifestPath, predictions: predictionsPath, out: outDir,
    });
    expect(result.eligible).to.equal(false);
    expect(result.corpus.coverage.ok).to.equal(false);
  });
});

describe('N2: report readiness (real overall success boolean, not a renamed partial-clean flag)', () => {
  const passingMetric = (value) => ({
    status: 'evaluated', numerator: Math.round(value * 100), denominator: 100, value,
  });
  const NOT_EVALUATED_METRIC = {
    status: 'not_evaluated', numerator: 0, denominator: 0, value: null,
  };
  const passingCandidateMetrics = {
    templateConsistency: passingMetric(CANDIDATE_TARGETS.templateConsistency),
    providerCommercialRecall: passingMetric(CANDIDATE_TARGETS.providerCommercialRecall),
    informationalPrecision: passingMetric(CANDIDATE_TARGETS.informationalPrecision),
  };
  const cleanCalibration = { changedCaseIds: [], unexplainedCaseIds: [], unexplainedCount: 0 };
  const computedCardEffect = {
    status: 'ok',
    scorerContentHash: 'a'.repeat(64),
    sourcePath: SCORER_PROVENANCE['card-effect-source-path'],
    sourceRevision: SCORER_PROVENANCE['card-effect-source-revision'],
    stats: {},
  };
  const fullEvidenceCounts = {
    calibrationCaseCount: REQUIRED_CALIBRATION_CASES,
    expertGoldCaseCount: REQUIRED_EXPERT_GOLD_CASES,
    candidateHashMatches: true,
  };

  it('is never ready when a required candidate metric is undefined (not_evaluated)', () => {
    const { ready, blockers } = computeReportReadiness({
      eligible: true,
      candidateMetrics: { ...passingCandidateMetrics, templateConsistency: NOT_EVALUATED_METRIC },
      calibration: cleanCalibration,
      cardEffect: computedCardEffect,
      ...fullEvidenceCounts,
    });
    expect(ready).to.equal(false);
    expect(blockers.some((b) => b.includes('templateConsistency is not evaluated'))).to.equal(true);
  });

  it('is never ready when a candidate metric is below its approved target', () => {
    const belowTargetMetrics = {
      ...passingCandidateMetrics, providerCommercialRecall: passingMetric(0.5),
    };
    const { ready, blockers } = computeReportReadiness({
      eligible: true,
      candidateMetrics: belowTargetMetrics,
      calibration: cleanCalibration,
      cardEffect: computedCardEffect,
      ...fullEvidenceCounts,
    });
    expect(ready).to.equal(false);
    expect(blockers.some((b) => b.includes('providerCommercialRecall is below target'))).to.equal(true);
  });

  it('is never ready with missing or incomplete calibration/gold evidence, even when metrics pass', () => {
    const missing = computeReportReadiness({
      eligible: true,
      candidateMetrics: passingCandidateMetrics,
      calibration: cleanCalibration,
      cardEffect: computedCardEffect,
      calibrationCaseCount: 0,
      expertGoldCaseCount: REQUIRED_EXPERT_GOLD_CASES,
    });
    expect(missing.ready).to.equal(false);
    expect(missing.blockers.some((b) => b.includes('calibration reference is empty'))).to.equal(true);

    const incomplete = computeReportReadiness({
      eligible: true,
      candidateMetrics: passingCandidateMetrics,
      calibration: cleanCalibration,
      cardEffect: computedCardEffect,
      calibrationCaseCount: 10,
      expertGoldCaseCount: 5,
    });
    expect(incomplete.ready).to.equal(false);
    expect(incomplete.blockers.some((b) => b.includes('calibration reference is incomplete'))).to.equal(true);
    expect(incomplete.blockers.some((b) => b.includes('expert-labelled gold set is incomplete'))).to.equal(true);
  });

  it('is never ready when the card-effect replay was not computed (blocked), even when metrics pass', () => {
    const { ready, blockers } = computeReportReadiness({
      eligible: true,
      candidateMetrics: passingCandidateMetrics,
      calibration: cleanCalibration,
      cardEffect: { status: 'blocked', reason: 'no scorer configured' },
      ...fullEvidenceCounts,
    });
    expect(ready).to.equal(false);
    expect(blockers).to.include('card-effect replay was not computed');
  });

  it('does not require the card-effect card to be Healthy — availability is required, its severity is not', () => {
    const { ready } = computeReportReadiness({
      eligible: true,
      candidateMetrics: passingCandidateMetrics,
      calibration: cleanCalibration,
      cardEffect: {
        ...computedCardEffect,
        stats: { baseline: { overallSeverity: 'red' }, candidate: { overallSeverity: 'amber' } },
      },
      ...fullEvidenceCounts,
    });
    expect(ready).to.equal(true);
  });

  it('I-1(c): is never ready when the predictions were made for a different candidate prompt', () => {
    const { ready, blockers } = computeReportReadiness({
      eligible: true,
      candidateMetrics: passingCandidateMetrics,
      calibration: cleanCalibration,
      cardEffect: computedCardEffect,
      ...fullEvidenceCounts,
      candidateHashMatches: false,
    });
    expect(ready).to.equal(false);
    expect(blockers.some((b) => /candidateHash does not match/.test(b))).to.equal(true);
  });

  it('I-1(c): fails closed when the candidate-hash binding was never checked', () => {
    const { candidateHashMatches: _, ...countsOnly } = fullEvidenceCounts;
    const { ready, blockers } = computeReportReadiness({
      eligible: true,
      candidateMetrics: passingCandidateMetrics,
      calibration: cleanCalibration,
      cardEffect: computedCardEffect,
      ...countsOnly,
    });
    expect(ready).to.equal(false);
    expect(blockers.some((b) => /candidateHash does not match/.test(b))).to.equal(true);
  });

  it('I-1(d): is never ready when a computed card-effect replay lacks scorer source path or revision', () => {
    const withoutPath = { ...computedCardEffect, sourcePath: null };
    const withoutRevision = { ...computedCardEffect, sourceRevision: null };
    const notACommit = { ...computedCardEffect, sourceRevision: 'main' };
    for (const cardEffect of [withoutPath, withoutRevision, notACommit]) {
      const { ready, blockers } = computeReportReadiness({
        eligible: true,
        candidateMetrics: passingCandidateMetrics,
        calibration: cleanCalibration,
        cardEffect,
        ...fullEvidenceCounts,
      });
      expect(ready).to.equal(false);
      expect(blockers.some((b) => /card-effect scorer provenance/.test(b))).to.equal(true);
    }
  });

  it('is ready when every required gate is both present and passing', () => {
    const { ready, blockers } = computeReportReadiness({
      eligible: true,
      candidateMetrics: passingCandidateMetrics,
      calibration: cleanCalibration,
      cardEffect: computedCardEffect,
      ...fullEvidenceCounts,
    });
    expect(ready).to.equal(true);
    expect(blockers).to.deep.equal([]);
  });

  describe('fully synthetic end-to-end positive case (generated fixtures, no real corpus)', () => {
    let dir;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'serenity-eval-n2-positive-'));
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    const languages = ['en', 'fr', 'es', 'de'];
    const industries = ['finance', 'retail', 'travel', 'health'];
    const libraries = ['lib-a', 'lib-b', 'lib-c', 'lib-d', 'lib-e'];
    const place = (i) => ({
      language: languages[i % languages.length],
      industry: industries[i % industries.length],
      libraryId: libraries[i % libraries.length],
    });
    const predictionRow = (variant, row, rawIntent) => ({
      caseId: row.caseId,
      variant,
      inputHash: computeInputHash(row),
      rawReason: 'ok',
      rawIntent,
      confidence: 0.9,
      tokens: null,
      latencyMs: 10,
      timeoutObservable: true,
      fallback: false,
      failureDetail: null,
    });

    function protocolFixture({
      templateGroupFor = () => 'positive-group',
      overrideRow = (row) => row,
    } = {}) {
      const rows = [];
      const baseline = [];
      const candidate = [];
      const add = (row, baselineIntent, candidateIntent) => {
        const finalRow = overrideRow(row);
        rows.push(finalRow);
        baseline.push(predictionRow('baseline', finalRow, baselineIntent));
        candidate.push(predictionRow('candidate', finalRow, candidateIntent));
      };

      // 60 calibration rows, also doubling as the template-consistency group
      // and the card-effect topic rows: candidate is perfectly consistent
      // ('Task' throughout) and unchanged from baseline (zero unexplained
      // calibration drift); baseline is deliberately noisy elsewhere, never here.
      for (let i = 0; i < REQUIRED_CALIBRATION_CASES; i += 1) {
        add(makeRow({
          caseId: `cal-${i}`,
          text: `synthetic calibration case ${i}`,
          ...place(i),
          calibrationSet: true,
          templateGroup: templateGroupFor(i),
          topic: 'positive-topic',
          primaryIntent: 'Task',
          volume: 10,
        }), 'Task', 'Task');
      }

      // 20 provider-Commercial-recall rows: candidate always correct, baseline wrong half the time.
      for (let i = 0; i < 20; i += 1) {
        add(makeRow({
          caseId: `prov-${i}`,
          text: `synthetic provider case ${i}`,
          ...place(i),
          rule: RULE.PROVIDER_SELF_DIRECTED,
        }), i % 2 === 0 ? 'Commercial' : 'Task', 'Commercial');
      }

      // 100 expert-gold Informational-precision rows: candidate always
      // correct, baseline wrong half the time.
      for (let i = 0; i < REQUIRED_EXPERT_GOLD_CASES; i += 1) {
        add(makeRow({
          caseId: `gold-${i}`,
          text: `synthetic expert gold case ${i}`,
          ...place(i),
          goldSource: 'expert',
          goldIntent: 'Informational',
        }), i % 2 === 0 ? 'Informational' : 'Task', 'Informational');
      }
      return { rows, baseline, candidate };
    }

    async function runSyntheticReport({
      fixture = protocolFixture(),
      candidateHash = sha256Hex(SERENITY_INTENT_SYSTEM_PROMPT),
      examples,
      candidateTaxonomy,
      values = {},
    } = {}) {
      const scorerFile = join(dir, 'scorer.mjs');
      writeFileSync(scorerFile, `
        export function buildTopicRows(rows) {
          const byTopic = new Map();
          for (const row of rows) {
            if (!byTopic.has(row.prompt_topic)) byTopic.set(row.prompt_topic, { topic: row.prompt_topic, counts: {} });
            const entry = byTopic.get(row.prompt_topic);
            if (row.userIntent) entry.counts[row.userIntent] = (entry.counts[row.userIntent] ?? 0) + 1;
          }
          return [...byTopic.values()];
        }
        export function computeTopicAlignment(rows) {
          const topics = rows.filter((r) => Object.keys(r.counts).length > 0).map((r) => ({ topic: r.topic }));
          return { topics, total: topics.length, overallSeverity: 'default' };
        }
      `);

      const manifestPath = join(dir, 'manifest.json');
      writeFileSync(manifestPath, JSON.stringify(fixture.rows));
      const artifact = {
        mode: 'live',
        manifestHash: computeManifestIdentity(fixture.rows),
        baselineHash: 'b'.repeat(64),
        candidateHash,
        deploymentName: 'gpt-4.1',
        apiVersion: '2024-01-01',
        settings: GENERATION_SETTINGS,
        minimumConfidence: MINIMUM_CONFIDENCE,
        invokeTimeoutMs: INVOKE_TIMEOUT_MS,
        systemPromptChars: { baseline: 500, candidate: 480 },
        baseline: fixture.baseline,
        candidate: fixture.candidate,
      };
      const predictionsPath = join(dir, 'predictions.json');
      writeFileSync(predictionsPath, JSON.stringify(artifact));
      const exampleValues = {};
      if (examples !== undefined) {
        exampleValues.examples = join(dir, 'examples.json');
        writeFileSync(exampleValues.examples, JSON.stringify(examples));
      }

      const result = await runReportCommand({
        manifest: manifestPath,
        predictions: predictionsPath,
        out: join(dir, 'out'),
        'card-effect-util': scorerFile,
        ...SCORER_PROVENANCE,
        ...exampleValues,
        ...values,
      }, { candidateTaxonomy });
      return { result, rows: fixture.rows, scorerFile };
    }

    const NOT_ELIGIBLE = 'corpus is not eligible (schema/coverage/leakage)';

    it('is ready end-to-end when the complete protocol (60 calibration + 100 expert-gold + passing candidate targets + computed card-effect) is met — baseline can legitimately fail its own numbers', async () => {
      const { result, rows, scorerFile } = await runSyntheticReport();

      expect(result.corpus.leakage.status).to.equal('checked_clean');
      expect(result.corpus.leakage.exampleSet).to.deep.equal({
        count: SERENITY_INTENT_EXAMPLES.length,
        hash: evalScript.computeExampleSetHash(SERENITY_INTENT_EXAMPLES),
        suppliedHash: null,
      });
      expect(result.identity.candidateHash).to.equal(sha256Hex(SERENITY_INTENT_SYSTEM_PROMPT));
      expect(result.identity.currentCandidateHash).to.equal(classifierIdentity({}).classifierHash);
      expect(result.identity.candidateHashMatches).to.equal(true);
      expect(result.metrics.candidate.templateConsistency).to.deep.include({
        value: 1, supportedGroupCount: 1, excludedSingletonRows: 0,
      });
      expect(result.metrics.candidate.providerCommercialRecall.value).to.equal(1);
      expect(result.metrics.candidate.informationalPrecision.value).to.equal(1);
      expect(result.metrics.baseline.providerCommercialRecall.value).to.be.lessThan(
        CANDIDATE_TARGETS.providerCommercialRecall,
      );
      expect(result.cardEffect.status).to.equal('ok');
      expect(result.cardEffect).to.deep.include({
        sourcePath: SCORER_PROVENANCE['card-effect-source-path'],
        sourceRevision: SCORER_PROVENANCE['card-effect-source-revision'],
        scorerContentHash: sha256Hex(readFileSync(scorerFile, 'utf8')),
      });
      expect(result.protocol).to.deep.equal({
        calibrationCaseCount: REQUIRED_CALIBRATION_CASES,
        requiredCalibrationCases: REQUIRED_CALIBRATION_CASES,
        expertGoldCaseCount: REQUIRED_EXPERT_GOLD_CASES,
        requiredExpertGoldCases: REQUIRED_EXPERT_GOLD_CASES,
      });
      expect(result.transitions.aggregate.total).to.equal(rows.length);
      expect(result.metrics.candidate.latency.count).to.equal(rows.length);
      expect(result.blockers).to.deep.equal([]);
      expect(result.ready).to.equal(true);
    });

    it('I-1(a): a manifest case repeating a shipped few-shot example blocks readiness with no operator export', async () => {
      const fixture = protocolFixture({
        overrideRow: (row) => (row.caseId === 'gold-0' ? { ...row, text: SERENITY_INTENT_EXAMPLES[5].text } : row),
      });
      const { result } = await runSyntheticReport({ fixture });
      expect(result.corpus.leakage.status).to.equal('checked_leaking');
      expect(result.corpus.leakage.caseIds).to.deep.equal(['gold-0']);
      expect(result.blockers).to.deep.equal([NOT_ELIGIBLE]);
      expect(result.ready).to.equal(false);
    });

    it('I-1(a): an empty operator example export cannot grant readiness', async () => {
      const { result } = await runSyntheticReport({ examples: [] });
      expect(result.corpus.leakage.status).to.equal('example_set_mismatch');
      expect(result.corpus.leakage.exampleSet.count).to.equal(SERENITY_INTENT_EXAMPLES.length);
      expect(result.blockers).to.deep.equal([NOT_ELIGIBLE]);
      expect(result.ready).to.equal(false);
    });

    it('I-1(a): a stale operator example export cannot grant readiness', async () => {
      const stale = SERENITY_INTENT_EXAMPLES.slice(0, -1);
      const { result } = await runSyntheticReport({ examples: stale });
      expect(result.corpus.leakage.status).to.equal('example_set_mismatch');
      expect(result.blockers).to.deep.equal([NOT_ELIGIBLE]);
      expect(result.ready).to.equal(false);
    });

    it('I-1(a): an exact export of the shipped examples is accepted and its hash recorded', async () => {
      const exported = JSON.parse(JSON.stringify(SERENITY_INTENT_EXAMPLES));
      const { result } = await runSyntheticReport({ examples: exported });
      const { leakage } = result.corpus;
      expect(leakage.status).to.equal('checked_clean');
      expect(leakage.exampleSet.suppliedHash).to.equal(leakage.exampleSet.hash);
      expect(result.ready).to.equal(true);
    });

    it('I-1(a): a candidate with no few-shot examples cannot grant readiness', async () => {
      const candidateTaxonomy = makeCandidateTaxonomy('injected candidate prompt', () => null, []);
      const { result } = await runSyntheticReport({
        candidateTaxonomy, candidateHash: sha256Hex('injected candidate prompt'),
      });
      expect(result.corpus.leakage.status).to.equal('example_set_empty');
      expect(result.identity.candidateHashMatches).to.equal(true);
      expect(result.blockers).to.deep.equal([NOT_ELIGIBLE]);
      expect(result.ready).to.equal(false);
    });

    it('I-1(b): singleton template groups never satisfy template consistency', async () => {
      const fixture = protocolFixture({ templateGroupFor: (i) => `singleton-${i}` });
      const { result } = await runSyntheticReport({ fixture });
      expect(result.metrics.candidate.templateConsistency).to.deep.equal({
        status: 'not_evaluated',
        numerator: 0,
        denominator: 0,
        value: null,
        supportedGroupCount: 0,
        excludedSingletonRows: REQUIRED_CALIBRATION_CASES,
      });
      expect(result.blockers).to.deep.equal(['templateConsistency is not evaluated']);
      expect(result.ready).to.equal(false);
    });

    it('I-1(c): predictions for a different candidate prompt block readiness but keep their diagnostics', async () => {
      const { result } = await runSyntheticReport({ candidateHash: 'f'.repeat(64) });
      const shippedHash = sha256Hex(SERENITY_INTENT_SYSTEM_PROMPT);
      expect(result.identity.candidateHash).to.equal('f'.repeat(64));
      expect(result.identity.currentCandidateHash).to.equal(shippedHash);
      expect(result.identity.candidateHashMatches).to.equal(false);
      expect(result.metrics.candidate.providerCommercialRecall.value).to.equal(1);
      expect(result.cardEffect.status).to.equal('ok');
      expect(result.blockers).to.have.lengthOf(1);
      expect(result.blockers[0]).to.match(/candidateHash does not match/);
      expect(result.ready).to.equal(false);
    });

    it('I-1(d): a computed card-effect replay without scorer source path and revision blocks readiness', async () => {
      const { result } = await runSyntheticReport({
        values: { 'card-effect-source-path': undefined, 'card-effect-source-revision': undefined },
      });
      expect(result.cardEffect.status).to.equal('ok');
      expect(result.cardEffect).to.deep.include({ sourcePath: null, sourceRevision: null });
      expect(result.blockers).to.have.lengthOf(1);
      expect(result.blockers[0]).to.match(/card-effect scorer provenance/);
      expect(result.ready).to.equal(false);
    });

    it('final-review probe P-1: empty export, singleton groups, stale candidate and an unattested scorer together are never ready', async () => {
      const { result } = await runSyntheticReport({
        fixture: protocolFixture({ templateGroupFor: (i) => `singleton-${i}` }),
        examples: [],
        candidateHash: 'f'.repeat(64),
        values: { 'card-effect-source-path': undefined, 'card-effect-source-revision': undefined },
      });
      expect(result.ready).to.equal(false);
      expect(result.blockers).to.include(NOT_ELIGIBLE);
      expect(result.blockers).to.include('templateConsistency is not evaluated');
      expect(result.blockers.some((b) => /candidateHash does not match/.test(b))).to.equal(true);
      expect(result.blockers.some((b) => /card-effect scorer provenance/.test(b))).to.equal(true);
    });
  });
});

describe('serenity-intent-eval: predict command (unit, injectable taxonomy — never a real model call)', () => {
  let dir;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'serenity-eval-predict-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeManifestAndBaseline() {
    // I8: predict's live path now preflights corpus coverage, so this fixture
    // must itself be coverage-eligible (>=4 languages/industries, no library
    // over 50% share), not just schema-valid.
    const rows = [
      makeRow({
        caseId: 'c1', text: 'hello world', libraryId: 'a', language: 'en', industry: 'finance',
      }),
      makeRow({
        caseId: 'c2', text: 'bonjour monde', libraryId: 'b', language: 'fr', industry: 'retail',
      }),
      makeRow({
        caseId: 'c3', text: 'hola mundo', libraryId: 'c', language: 'es', industry: 'travel',
      }),
      makeRow({
        caseId: 'c4', text: 'hallo welt', libraryId: 'd', language: 'de', industry: 'health',
      }),
    ];
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(rows));
    const baselineSnapshot = makeBaselineSnapshot();
    const baselinePath = join(dir, 'baseline.json');
    writeFileSync(baselinePath, JSON.stringify(baselineSnapshot));
    return { rows, manifestPath, baselinePath };
  }

  it('defaults to a no-call plan and writes it privately', async () => {
    const { manifestPath, baselinePath } = writeManifestAndBaseline();
    const outDir = join(dir, 'out');
    const taxonomy = makeCandidateTaxonomy('candidate text');
    const result = await runPredictCommand({
      manifest: manifestPath, out: outDir, 'baseline-snapshot': baselinePath, 'confirm-live': false,
    }, { candidateTaxonomy: taxonomy, context: { env: {} } });
    expect(result.mode).to.equal('planned');
    expect(JSON.parse(readFileSync(join(outDir, 'predict-plan.json'), 'utf8')).mode).to.equal('planned');
  });

  it('refuses live execution without confirm-live + operator-approved + a separate env token', async () => {
    const { manifestPath, baselinePath } = writeManifestAndBaseline();
    const outDir = join(dir, 'out');
    const taxonomy = makeCandidateTaxonomy('candidate text');
    await expect(runPredictCommand({
      manifest: manifestPath, out: outDir, 'baseline-snapshot': baselinePath, 'confirm-live': true, 'operator-approved': true,
    }, { candidateTaxonomy: taxonomy, context: { env: {} } })).to.be.rejectedWith(EvalError, /operator/);
  });

  it('executes live with an injected classifier and writes a unified, identity-bound artifact', async () => {
    const { rows, manifestPath, baselinePath } = writeManifestAndBaseline();
    const outDir = join(dir, 'out');
    const fakeClassify = async () => 'Task';
    const taxonomy = makeCandidateTaxonomy('candidate text', () => fakeClassify);
    const result = await runPredictCommand({
      manifest: manifestPath,
      out: outDir,
      'baseline-snapshot': baselinePath,
      'confirm-live': true,
      'operator-approved': true,
    }, { candidateTaxonomy: taxonomy, context: { env: { SERENITY_EVAL_OPERATOR_APPROVAL: 'approved-by-ops' } } });
    expect(result.mode).to.equal('live');
    expect(result.manifestHash).to.equal(computeManifestIdentity(rows));
    expect(result.baseline).to.have.lengthOf(4);
    expect(result.candidate).to.have.lengthOf(4);
    expect(result.systemPromptChars.candidate).to.equal('candidate text'.length);
    const written = JSON.parse(readFileSync(join(outDir, 'predict-live.json'), 'utf8'));
    expect(written.baseline[0].rawIntent).to.equal('Task');
  });

  it('chains a REAL generated predict artifact into report end-to-end (not a hand-assembled one)', async () => {
    const { manifestPath, baselinePath } = writeManifestAndBaseline();
    const predictOutDir = join(dir, 'predict-out');
    const fakeClassify = async () => 'Task';
    const taxonomy = makeCandidateTaxonomy('candidate text', () => fakeClassify);
    await runPredictCommand({
      manifest: manifestPath,
      out: predictOutDir,
      'baseline-snapshot': baselinePath,
      'confirm-live': true,
      'operator-approved': true,
    }, { candidateTaxonomy: taxonomy, context: { env: { SERENITY_EVAL_OPERATOR_APPROVAL: 'approved-by-ops' } } });

    const predictionsPath = join(predictOutDir, 'predict-live.json');
    const reportOutDir = join(dir, 'report-out');
    const report = await runReportCommand({
      manifest: manifestPath, predictions: predictionsPath, out: reportOutDir,
    }, { candidateTaxonomy: taxonomy });
    expect(report.identity.manifestHash).to.equal(computeManifestIdentity(JSON.parse(readFileSync(manifestPath, 'utf8'))));
    expect(report.identity.candidateHashMatches).to.equal(true);
    expect(report.metrics.candidate.latency.count).to.equal(4);
  });
});

describe('I8: ALL input/output preflight precedes any paid classifier call', () => {
  let dir;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'serenity-eval-preflight-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const validRows = () => [
    makeRow({
      caseId: 'c1', text: 'hello world', libraryId: 'a', language: 'en', industry: 'finance',
    }),
    makeRow({
      caseId: 'c2', text: 'bonjour monde', libraryId: 'b', language: 'fr', industry: 'retail',
    }),
    makeRow({
      caseId: 'c3', text: 'hola mundo', libraryId: 'c', language: 'es', industry: 'travel',
    }),
    makeRow({
      caseId: 'c4', text: 'hallo welt', libraryId: 'd', language: 'de', industry: 'health',
    }),
  ];

  function makeCountingTaxonomy() {
    let calls = 0;
    const taxonomy = makeCandidateTaxonomy('candidate text', () => async (text) => {
      calls += 1;
      return `classified:${text}`;
    });
    return { taxonomy, getCalls: () => calls };
  }

  function writeBaseline() {
    const baselinePath = join(dir, 'baseline.json');
    writeFileSync(baselinePath, JSON.stringify(makeBaselineSnapshot()));
    return baselinePath;
  }

  async function expectRefusalWithZeroCalls(values, pattern) {
    const { taxonomy, getCalls } = makeCountingTaxonomy();
    await expect(runPredictCommand(values, {
      candidateTaxonomy: taxonomy,
      context: { env: { SERENITY_EVAL_OPERATOR_APPROVAL: 'approved-by-ops' } },
    })).to.be.rejectedWith(EvalError, pattern);
    expect(getCalls()).to.equal(0);
  }

  it('refuses an unsafe (non-private) existing --out directory before any classify call, not after an unrelated gate', async () => {
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(validRows()));
    const baselinePath = writeBaseline();
    const outDir = join(dir, 'out');
    mkdirSync(outDir, { mode: 0o755 });
    chmodSync(outDir, 0o755);
    await expectRefusalWithZeroCalls({
      manifest: manifestPath, out: outDir, 'baseline-snapshot': baselinePath, 'confirm-live': true, 'operator-approved': true,
    }, /private/);
  });

  it('refuses a manifest with a numeric caseId (schema refusal) before any classify call', async () => {
    const rows = validRows();
    rows[0] = { ...rows[0], caseId: 17 };
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(rows));
    const baselinePath = writeBaseline();
    await expectRefusalWithZeroCalls({
      manifest: manifestPath, out: join(dir, 'out'), 'baseline-snapshot': baselinePath, 'confirm-live': true, 'operator-approved': true,
    }, /schema validation/);
  });

  it('refuses a dangling --out path before any classify call', async () => {
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(validRows()));
    const baselinePath = writeBaseline();
    const outDir = join(dir, 'dangling-out');
    symlinkSync(join(dir, 'nowhere'), outDir);
    await expectRefusalWithZeroCalls({
      manifest: manifestPath, out: outDir, 'baseline-snapshot': baselinePath, 'confirm-live': true, 'operator-approved': true,
    }, /symlink/);
  });

  it('refuses an --out inside a Git repository before any classify call, and leaves no new directory behind', async () => {
    spawnSync('git', ['init', '--quiet', dir]);
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(validRows()));
    const baselinePath = writeBaseline();
    const outDir = join(dir, 'not', 'yet', 'created');
    await expectRefusalWithZeroCalls({
      manifest: manifestPath, out: outDir, 'baseline-snapshot': baselinePath, 'confirm-live': true, 'operator-approved': true,
    }, /Git/);
    expect(existsSync(join(dir, 'not'))).to.equal(false);
  });

  it('refuses an ineligible (coverage-failing) corpus before any classify call', async () => {
    // Schema-valid (distinct text, otherwise valid) but coverage-ineligible —
    // isolates the coverage gate specifically, not an unrelated schema failure.
    const twoLanguageRows = [
      makeRow({
        caseId: 'r1', text: 'first coverage-ineligible case', language: 'en', industry: 'finance',
      }),
      makeRow({
        caseId: 'r2', text: 'second coverage-ineligible case', language: 'en', industry: 'finance',
      }),
    ];
    expect(validateManifest(twoLanguageRows).ok).to.equal(true);
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(twoLanguageRows));
    const baselinePath = writeBaseline();
    await expectRefusalWithZeroCalls({
      manifest: manifestPath, out: join(dir, 'out'), 'baseline-snapshot': baselinePath, 'confirm-live': true, 'operator-approved': true,
    }, /coverage/);
  });

  it('I-1(a): refuses a manifest repeating a candidate few-shot example before any classify call, with no export supplied', async () => {
    const rows = validRows();
    rows[2] = { ...rows[2], text: SYNTHETIC_EXAMPLES[0].text };
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(rows));
    const baselinePath = writeBaseline();
    await expectRefusalWithZeroCalls({
      manifest: manifestPath, out: join(dir, 'out'), 'baseline-snapshot': baselinePath, 'confirm-live': true, 'operator-approved': true,
    }, /few-shot/);
  });

  it('I-1(a): refuses an example export that differs from the candidate examples before any classify call', async () => {
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(validRows()));
    const examplesPath = join(dir, 'examples.json');
    writeFileSync(examplesPath, '[]');
    const baselinePath = writeBaseline();
    await expectRefusalWithZeroCalls({
      manifest: manifestPath,
      examples: examplesPath,
      out: join(dir, 'out'),
      'baseline-snapshot': baselinePath,
      'confirm-live': true,
      'operator-approved': true,
    }, /does not match the candidate/);
  });

  it('I-1(a): refuses a candidate with no few-shot examples before building or calling a classifier', async () => {
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(validRows()));
    const baselinePath = writeBaseline();
    let factoryCalls = 0;
    const factory = () => {
      factoryCalls += 1;
      return async () => 'Task';
    };
    await expect(runPredictCommand({
      manifest: manifestPath,
      out: join(dir, 'out'),
      'baseline-snapshot': baselinePath,
      'confirm-live': true,
      'operator-approved': true,
    }, {
      candidateTaxonomy: makeCandidateTaxonomy('candidate text', factory, []),
      context: { env: { SERENITY_EVAL_OPERATOR_APPROVAL: 'approved-by-ops' } },
    })).to.be.rejectedWith(EvalError, /example set is empty/);
    expect(factoryCalls).to.equal(0);
  });

  // --- Fix round 3 / I8 residual: output-target failures discovered only
  // AFTER every paid classify call (round-2 re-review probes 1 and 2). ---

  it('fails before any classify call when the selected output sits below an unwritable parent (simulated EACCES, no real permission bits / no root dependency)', async () => {
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(validRows()));
    const baselinePath = writeBaseline();
    const outDir = join(dir, 'unwritable-parent', 'out');
    const { taxonomy, getCalls } = makeCountingTaxonomy();

    // A real chmod-based unwritable parent is root-dependent (root ignores
    // permission bits, so this would silently pass as a no-op in a root-run
    // CI container). Simulate the OS failure at the one narrow collaborator
    // the implementation actually calls, and verify the stub truly
    // intercepted the named ESM import (not a silent bypass). Uses an owned
    // per-test sandbox — never the bare `sinon` object/default sandbox,
    // which other specs sharing this process could restore out from under us.
    const sandbox = sinon.createSandbox();
    const eacces = Object.assign(new Error('EACCES: permission denied, mkdir'), { code: 'EACCES' });
    const mkdirStub = sandbox.stub(fs, 'mkdirSync').throws(eacces);
    syncBuiltinESMExports();
    try {
      await expect(runPredictCommand({
        manifest: manifestPath,
        out: outDir,
        'baseline-snapshot': baselinePath,
        'confirm-live': true,
        'operator-approved': true,
      }, {
        candidateTaxonomy: taxonomy,
        context: { env: { SERENITY_EVAL_OPERATOR_APPROVAL: 'approved-by-ops' } },
      })).to.be.rejectedWith(EvalError, /could not be created|not writable/i);
      expect(mkdirStub.called, 'stub must actually intercept the mkdirSync call').to.equal(true);
      expect(getCalls()).to.equal(0);
    } finally {
      sandbox.restore();
      syncBuiltinESMExports();
    }
  });

  it('fails before any classify call when the safe, owned, private output directory already contains a dangling predict-live.json symlink', async () => {
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(validRows()));
    const baselinePath = writeBaseline();
    const outDir = join(dir, 'safe-out');
    mkdirSync(outDir, { mode: 0o700 });
    symlinkSync(join(outDir, 'nowhere'), join(outDir, 'predict-live.json'));
    await expectRefusalWithZeroCalls({
      manifest: manifestPath,
      out: outDir,
      'baseline-snapshot': baselinePath,
      'confirm-live': true,
      'operator-approved': true,
    }, /symlink/);
  });
});

describe('serenity-intent-eval: CLI end-to-end (offline, real subprocess, synthetic fixtures)', () => {
  let dir;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'serenity-eval-cli-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function runCli(args) {
    return spawnSync(process.execPath, [SCRIPT_PATH, ...args], { encoding: 'utf8' });
  }

  const fourWayRows = () => [
    makeRow({
      caseId: '1', libraryId: 'a', language: 'en', industry: 'finance', text: 'PROMPT_TEXT_MARKER_ONE',
    }),
    makeRow({
      caseId: '2', libraryId: 'b', language: 'pt', industry: 'retail', text: 'two',
    }),
    makeRow({
      caseId: '3', libraryId: 'c', language: 'de', industry: 'travel', text: 'three',
    }),
    makeRow({
      caseId: '4', libraryId: 'd', language: 'es', industry: 'health', text: 'four',
    }),
  ];

  it('validate runs offline via the real CLI and writes a private report without leaking prompt text to stdout', () => {
    const rows = fourWayRows();
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(rows));
    const outDir = join(dir, 'out');
    const result = runCli(['validate', '--manifest', manifestPath, '--out', outDir]);
    expect(result.status).to.equal(0);
    expect(result.stdout).to.not.include('PROMPT_TEXT_MARKER_ONE');
    const report = JSON.parse(readFileSync(join(outDir, 'validate-report.json'), 'utf8'));
    expect(report.leakage.status).to.equal('checked_clean');
    expect(report.leakage.exampleSet.count).to.equal(SERENITY_INTENT_EXAMPLES.length);
    expect(report.ok).to.equal(true);
  });

  it('report consumes a synthetic predictions artifact end-to-end via the real CLI, never calling a model', () => {
    const rows = fourWayRows();
    const manifestPath = join(dir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(rows));
    const predictionRow = (variant, row, rawIntent) => ({
      caseId: row.caseId,
      variant,
      inputHash: computeInputHash(row),
      rawReason: 'ok',
      rawIntent,
      confidence: 0.9,
      tokens: null,
      latencyMs: 10,
      fallback: false,
      fallbackKind: 'none',
      retainedValues: null,
      effectiveIntent: rawIntent,
      failureDetail: null,
    });
    const artifact = {
      mode: 'live',
      manifestHash: computeManifestIdentity(rows),
      baselineHash: 'b'.repeat(64),
      candidateHash: 'c'.repeat(64),
      deploymentName: 'gpt-4.1',
      apiVersion: '2024-01-01',
      settings: GENERATION_SETTINGS,
      minimumConfidence: MINIMUM_CONFIDENCE,
      invokeTimeoutMs: INVOKE_TIMEOUT_MS,
      systemPromptChars: { baseline: 100, candidate: 102 },
      baseline: rows.map((row) => predictionRow('baseline', row, 'Task')),
      candidate: rows.map((row) => predictionRow('candidate', row, 'Task')),
    };
    const predictionsPath = join(dir, 'predictions.json');
    writeFileSync(predictionsPath, JSON.stringify(artifact));
    const outDir = join(dir, 'out');
    const result = runCli(['report', '--manifest', manifestPath, '--predictions', predictionsPath, '--out', outDir]);
    expect(result.status, result.stderr).to.equal(0);
    expect(result.stdout).to.not.include('PROMPT_TEXT_MARKER_ONE');
    const report = JSON.parse(readFileSync(join(outDir, 'eval-report.json'), 'utf8'));
    expect(report.identity.manifestHash).to.equal(computeManifestIdentity(rows));
  });
});

describe('serenity-intent-eval: import-without-side-effects (real child process, I9)', () => {
  it('importing the module as a library produces no stdout/stderr and exits 0', () => {
    const moduleUrl = new URL('../../scripts/serenity-intent-eval.mjs', import.meta.url).href;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `import('${moduleUrl}');`], {
      encoding: 'utf8',
    });
    expect(result.status).to.equal(0);
    expect(result.stdout).to.equal('');
    expect(result.stderr).to.equal('');
  });
});
