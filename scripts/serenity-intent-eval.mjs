#!/usr/bin/env node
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

/* eslint-disable no-console */

import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, isAbsolute, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import { createIntentClassifier } from '../src/support/intent-classifier.js';
import {
  SERENITY_INTENT_CATEGORY_SPEC, SERENITY_INTENT_EXAMPLES,
} from '../src/support/serenity/intent-taxonomy.js';

/**
 * Offline-first evaluation CLI for the Serenity intent classifier (LLMO-8568
 * task 1). Compares a baseline category spec (pinned to an isolated source
 * snapshot) against the current/candidate production category spec, using
 * the SAME production factory (`createIntentClassifier`) for both variants —
 * only the system-prompt text differs. `validate` and `report` never call a
 * model; `predict` defaults to a no-call plan and requires `--confirm-live`
 * plus a separately-set operator-approval signal before it will.
 */

export class EvalError extends Error {}

function requireCondition(condition, message) {
  if (!condition) {
    throw new EvalError(message);
  }
}

// The 5-value Serenity taxonomy and the fixed, approved call contract
// (serenity-docs#32) — binding for both baseline and candidate variants.
export const INTENT_VALUES = Object.freeze([
  'Informational', 'Task', 'Commercial', 'Transactional', 'Navigational',
]);
export const MINIMUM_CONFIDENCE = 0.5;
export const INVOKE_TIMEOUT_MS = 3000;
export const MAX_INPUT_CHARS = 2000;
export const GENERATION_SETTINGS = Object.freeze({
  temperature: 0, maxTokens: 150, responseFormat: 'json_object', maxInputChars: MAX_INPUT_CHARS,
});

// Explicit rule annotations a manifest row may carry, mirroring the
// disambiguation rules in the binding constraints: provider naming/listing/
// identification is Commercial, but a personal recommend-for-me provider ask
// stays Task and is excluded from the provider-Commercial-recall denominator.
export const RULE = Object.freeze({
  PROVIDER_SELF_DIRECTED: 'provider_self_directed',
  PROVIDER_PERSONAL_RECOMMEND: 'provider_personal_recommend',
  EXPLANATION: 'explanation',
  PROCEDURAL_STEPS: 'procedural_steps',
  DIRECT_ACTION: 'direct_action',
  DESTINATION_LOOKUP: 'destination_lookup',
  SINGLE_BRAND_RESEARCH: 'single_brand_research',
});

// I6: stored-label source and human-verified gold are independent
// dimensions. `storedSource` describes where the row's CURRENT `storedIntent`
// came from (never proof of gold); `goldSource` is separate and the ONLY
// value that qualifies a row as gold-verified is `'expert'`.
export const STORED_SOURCE_VALUES = Object.freeze(['config', 'migration', 'unknown']);
export const GOLD_SOURCE_VALUES = Object.freeze(['expert']);

// I4: which production caller path a row models. `create` = synchronous
// prompt creation (defaults an unresolved result to Informational). `reclassify`
// = project reclassification (an unresolved result leaves the existing
// `storedIntents` set completely untouched — zero, one, or many entries).
export const CALLER_CONTEXTS = Object.freeze(['create', 'reclassify']);

export const MIN_LANGUAGES = 4;
export const MIN_INDUSTRIES = 4;
export const MAX_LIBRARY_SHARE = 0.5;

// N2: the approved evaluation protocol's named reference-evidence sizes and
// CANDIDATE-only quality targets (the baseline is a diagnostic control and is
// never required to meet these — it can legitimately fail).
export const REQUIRED_CALIBRATION_CASES = 60;
export const REQUIRED_EXPERT_GOLD_CASES = 100;
export const MIN_TEMPLATE_GROUP_ROWS = 2;
export const CANDIDATE_TARGETS = Object.freeze({
  templateConsistency: 0.95,
  providerCommercialRecall: 0.95,
  informationalPrecision: 0.90,
});

const PINNED_SOURCE_REVISION_PREFIX = '6ece363c9';
const COMMIT_REVISION = /^[0-9a-f]{7,40}$/i;

export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function normalizeText(text) {
  return String(text ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

// Strips the region/script subtag an already-tagged locale carries (en-US ->
// en, de-CH -> de). This is NOT territory-to-language inference — the
// language is already explicit as the tag's primary subtag; only the
// locale-specific suffix is dropped so coverage counts languages, not locales.
export function normalizeLanguageTag(tag) {
  return String(tag ?? '').trim().toLowerCase().split('-')[0];
}

/**
 * N1: `storedIntents` (array) is the single canonical source of truth for a
 * row's existing stored tag set — representable as zero, one, or many
 * values. A singular `storedIntent` is only a convenience mirror of a
 * single-value set: when `storedIntents` is absent, `storedIntent` (if any)
 * becomes the canonical one-element set. `storedIntent: 'Task'` is NEVER
 * treated as "no tag" — `validateRow` rejects the two fields disagreeing.
 */
export function canonicalStoredIntents(row) {
  if (Array.isArray(row?.storedIntents)) {
    return row.storedIntents;
  }
  if (row?.storedIntent != null) {
    return [row.storedIntent];
  }
  return [];
}

// --- Manifest schema -------------------------------------------------------

export function validateRow(row) {
  const errors = [];
  const str = (value) => hasText(value);
  const required = [
    ['caseId', row?.caseId], ['libraryId', row?.libraryId], ['projectId', row?.projectId],
    ['text', row?.text], ['language', row?.language], ['industry', row?.industry],
  ];
  for (const [field, value] of required) {
    if (!str(value)) {
      errors.push(`${field} must be a non-empty string`);
    }
  }
  const storedIntent = row?.storedIntent ?? null;
  if (!(storedIntent === null || INTENT_VALUES.includes(storedIntent))) {
    errors.push('storedIntent must be null or a canonical intent value');
  }
  const storedSource = row?.storedSource ?? null;
  if (!(storedSource === null || STORED_SOURCE_VALUES.includes(storedSource))) {
    errors.push('storedSource must be null or one of the known stored-label source values');
  }
  const goldSource = row?.goldSource ?? null;
  if (!(goldSource === null || GOLD_SOURCE_VALUES.includes(goldSource))) {
    errors.push('goldSource must be null or "expert"');
  }
  const goldIntent = row?.goldIntent ?? null;
  if (!(goldIntent === null || INTENT_VALUES.includes(goldIntent))) {
    errors.push('goldIntent must be null or a canonical intent value');
  }
  if (goldSource === 'expert' && goldIntent === null) {
    errors.push('an expert goldSource row must declare a non-null goldIntent');
  }
  const rule = row?.rule ?? null;
  if (!(rule === null || Object.values(RULE).includes(rule))) {
    errors.push('rule must be null or a known rule annotation');
  }
  if (row?.templateGroup != null && row?.pairId != null) {
    errors.push('templateGroup and pairId are mutually exclusive');
  }
  const callerContext = row?.callerContext ?? 'create';
  if (!CALLER_CONTEXTS.includes(callerContext)) {
    errors.push('callerContext must be "create" or "reclassify"');
  }
  if (row?.storedIntents != null) {
    const validSet = Array.isArray(row.storedIntents)
      && row.storedIntents.every((value) => INTENT_VALUES.includes(value));
    if (!validSet) {
      errors.push('storedIntents must be an array of canonical intent values');
    } else if (
      storedIntent !== null
      && !(row.storedIntents.length === 1 && row.storedIntents[0] === storedIntent)
    ) {
      errors.push('storedIntent and storedIntents are inconsistent');
    }
  }
  for (const [field, value] of [['topic', row?.topic], ['primaryIntent', row?.primaryIntent]]) {
    if (value != null && !hasText(value)) {
      errors.push(`${field} must be a non-empty string when present`);
    }
  }
  if (row?.volume != null && !(Number.isFinite(row.volume) && row.volume >= 0)) {
    errors.push('volume must be a non-negative finite number when present');
  }
  if (row?.calibrationSet != null && typeof row.calibrationSet !== 'boolean') {
    errors.push('calibrationSet must be a boolean when present');
  }
  if (row?.adjudication != null && typeof row.adjudication !== 'string') {
    errors.push('adjudication must be a string when present');
  }
  return errors;
}

export function validateManifest(rows) {
  requireCondition(Array.isArray(rows), 'Manifest must be an array of rows');
  const seenCaseIds = new Set();
  const seenTextByScope = new Map();
  const rowErrors = [];
  for (const row of rows) {
    const errors = validateRow(row);
    const caseId = hasText(row?.caseId) ? row.caseId : '(missing)';
    if (seenCaseIds.has(caseId)) {
      errors.push(`duplicate caseId: ${caseId}`);
    }
    seenCaseIds.add(caseId);
    // Scoped to library/project: identical text is a real re-entered
    // duplicate within one customer's case set, but the same text occurring
    // for a DIFFERENT library/project is a separate customer context and
    // must never be conflated with this one.
    if (hasText(row?.libraryId) && hasText(row?.projectId) && hasText(row?.text)) {
      const scopeKey = `${row.libraryId}::${row.projectId}`;
      const normalized = normalizeText(row.text);
      const seenTexts = seenTextByScope.get(scopeKey) ?? new Set();
      if (seenTexts.has(normalized)) {
        errors.push(`duplicate text within library/project ${scopeKey}: case ${caseId}`);
      }
      seenTexts.add(normalized);
      seenTextByScope.set(scopeKey, seenTexts);
    }
    if (errors.length > 0) {
      rowErrors.push({ caseId, errors });
    }
  }
  return { ok: rowErrors.length === 0, rowErrors };
}

// --- Corpus coverage ---------------------------------------------------------

export function computeCoverage(rows) {
  const languages = new Set(rows.map((row) => normalizeLanguageTag(row.language)));
  const industries = new Set(rows.map((row) => row.industry));
  const libraryCounts = new Map();
  for (const row of rows) {
    libraryCounts.set(row.libraryId, (libraryCounts.get(row.libraryId) ?? 0) + 1);
  }
  const totalRaw = rows.length;
  const libraryShares = Object.fromEntries(
    [...libraryCounts.entries()].map(([id, count]) => [id, totalRaw > 0 ? count / totalRaw : 0]),
  );
  const maxLibraryShare = Math.max(0, ...Object.values(libraryShares));
  const violations = [];
  if (languages.size < MIN_LANGUAGES) {
    violations.push(`fewer than ${MIN_LANGUAGES} languages (${languages.size})`);
  }
  if (industries.size < MIN_INDUSTRIES) {
    violations.push(`fewer than ${MIN_INDUSTRIES} industries (${industries.size})`);
  }
  if (maxLibraryShare > MAX_LIBRARY_SHARE) {
    violations.push(`a library exceeds ${MAX_LIBRARY_SHARE * 100}% share (${(maxLibraryShare * 100).toFixed(1)}%)`);
  }
  return {
    totalRaw,
    languageCount: languages.size,
    industryCount: industries.size,
    libraryShares,
    maxLibraryShare,
    ok: violations.length === 0,
    violations,
  };
}

// --- Leakage between heldout manifest and few-shot examples -----------------

export function detectLeakage(manifestRows, exampleRows) {
  const exampleTexts = new Set(exampleRows.map((row) => normalizeText(row.text)));
  return manifestRows
    .filter((row) => exampleTexts.has(normalizeText(row.text)))
    .map((row) => row.caseId);
}

const EXAMPLE_FIELDS = Object.freeze(['text', 'intent', 'language', 'vertical', 'rule', 'pairId']);

/** Order-independent SHA-256 of a few-shot example set over its frozen metadata fields. */
export function computeExampleSetHash(examples) {
  const canonical = examples
    .map((example) => JSON.stringify(EXAMPLE_FIELDS.map((field) => example?.[field] ?? null)))
    .sort();
  return sha256Hex(JSON.stringify(canonical));
}

/**
 * Checks the manifest against the candidate's own few-shot examples. An operator export is
 * only a cross-check: it must be exactly the candidate set, so an empty or stale export can
 * never stand in for the real one.
 *
 * @param {object[]} rows - manifest rows.
 * @param {object[]} candidateExamples - the candidate taxonomy's `SERENITY_INTENT_EXAMPLES`.
 * @param {object[]|null} [suppliedExamples] - an operator-supplied export, if any.
 */
export function assessLeakage(rows, candidateExamples, suppliedExamples = null) {
  const examples = Array.isArray(candidateExamples) ? candidateExamples : [];
  const exampleSet = {
    count: examples.length,
    hash: computeExampleSetHash(examples),
    suppliedHash: suppliedExamples === null ? null : computeExampleSetHash(suppliedExamples),
  };
  const caseIds = detectLeakage(rows, examples);
  let status = caseIds.length === 0 ? 'checked_clean' : 'checked_leaking';
  if (examples.length === 0) {
    status = 'example_set_empty';
  } else if (exampleSet.suppliedHash !== null && exampleSet.suppliedHash !== exampleSet.hash) {
    status = 'example_set_mismatch';
  }
  return { status, caseIds, exampleSet };
}

// --- Loaders ------------------------------------------------------------

export function loadManifest(path) {
  const raw = readFileSync(path, 'utf8');
  let rows;
  try {
    rows = JSON.parse(raw);
  } catch {
    throw new EvalError('Manifest file is not valid JSON');
  }
  requireCondition(Array.isArray(rows), 'Manifest file must contain a JSON array');
  return rows;
}

export function loadExamples(path) {
  const raw = readFileSync(path, 'utf8');
  let rows;
  try {
    rows = JSON.parse(raw);
  } catch {
    throw new EvalError('Examples file is not valid JSON');
  }
  requireCondition(Array.isArray(rows), 'Examples file must contain a JSON array');
  return rows;
}

/**
 * Loads the isolated baseline source snapshot and verifies it is pinned and
 * internally consistent: the recorded `promptHash` is recomputed from the
 * snapshot's own `systemPrompt` text (never trusted standing alone), the
 * revision must be the approved `6ece363c9` pin, and generation settings must
 * match the approved contract. This is a private setup artifact read at
 * explicit operator request — not a bundled sibling-file dependency.
 */
export function loadBaselineSnapshot(path) {
  const raw = readFileSync(path, 'utf8');
  let snapshot;
  try {
    snapshot = JSON.parse(raw);
  } catch {
    throw new EvalError('Baseline snapshot is not valid JSON');
  }
  requireCondition(snapshot.schemaVersion === 1, 'Unsupported baseline snapshot schema version');
  requireCondition(
    typeof snapshot.sourceRevision === 'string'
      && snapshot.sourceRevision.startsWith(PINNED_SOURCE_REVISION_PREFIX),
    `Baseline must be pinned to source revision ${PINNED_SOURCE_REVISION_PREFIX}`,
  );
  requireCondition(
    typeof snapshot.sourceHash === 'string' && /^[0-9a-f]{32,}$/.test(snapshot.sourceHash),
    'Baseline sourceHash missing or malformed',
  );
  requireCondition(
    typeof snapshot.systemPrompt === 'string' && snapshot.systemPrompt.length > 0,
    'Baseline systemPrompt missing',
  );
  requireCondition(
    sha256Hex(snapshot.systemPrompt) === snapshot.promptHash,
    'Baseline promptHash does not match its systemPrompt text (snapshot may have been edited after capture)',
  );
  requireCondition(
    Array.isArray(snapshot.intentValues)
      && snapshot.intentValues.length === INTENT_VALUES.length
      && INTENT_VALUES.every((value) => snapshot.intentValues.includes(value)),
    'Baseline intentValues must match the canonical 5-value taxonomy',
  );
  requireCondition(
    snapshot.minimumConfidence === MINIMUM_CONFIDENCE,
    `Baseline minimumConfidence must equal the approved validity floor ${MINIMUM_CONFIDENCE}`,
  );
  requireCondition(
    snapshot.invokeTimeoutMs === INVOKE_TIMEOUT_MS,
    `Baseline invokeTimeoutMs must equal the approved per-call budget ${INVOKE_TIMEOUT_MS}ms`,
  );
  const settings = snapshot.generationSettings ?? {};
  requireCondition(
    settings.temperature === GENERATION_SETTINGS.temperature
      && settings.maxTokens === GENERATION_SETTINGS.maxTokens
      && settings.responseFormat === GENERATION_SETTINGS.responseFormat
      && settings.maxInputChars === GENERATION_SETTINGS.maxInputChars,
    'Baseline generationSettings diverged from the approved contract',
  );
  return snapshot;
}

// --- Shared category spec between baseline and candidate --------------------

/**
 * Builds the baseline and candidate category specs from the SAME production
 * factory input shape (`createIntentClassifier`'s `categorySpec`), differing
 * ONLY in `systemPrompt` — `parseResult` and `invokeTimeoutMs` are reused
 * as-is from the candidate (current source) spec, so both variants use the
 * same approved deployment/settings.
 */
export function buildCategorySpecs(baselineSnapshot, candidateTaxonomy) {
  const candidateSpec = candidateTaxonomy.SERENITY_INTENT_CATEGORY_SPEC;
  requireCondition(
    candidateSpec?.invokeTimeoutMs === INVOKE_TIMEOUT_MS,
    `Candidate invoke timeout diverged from the approved ${INVOKE_TIMEOUT_MS}ms budget`,
  );
  requireCondition(
    baselineSnapshot.invokeTimeoutMs === INVOKE_TIMEOUT_MS,
    `Baseline invoke timeout diverged from the approved ${INVOKE_TIMEOUT_MS}ms budget`,
  );
  return {
    baseline: { ...candidateSpec, systemPrompt: baselineSnapshot.systemPrompt },
    candidate: candidateSpec,
  };
}

// --- Deployment identity -----------------------------------------------------

export function resolveDeploymentIdentity(env = {}) {
  return {
    deploymentName: env.PROMPT_INTENT_CLASSIFICATION_DEPLOYMENT_NAME
      || env.AZURE_OPEN_AI_API_DEPLOYMENT_NAME || null,
    apiVersion: env.AZURE_OPEN_AI_API_VERSION || null,
  };
}

// --- I2: evaluated-manifest identity (annotation-insensitive) ---------------

/**
 * Identity hash of a case: caseId + text ONLY. Deliberately excludes every
 * annotation field (gold/rule/calibration/topic/...) so adding an annotation
 * after predicting never invalidates already-paid-for predictions. A changed
 * caseId or text — the only things that actually change what was called —
 * changes this hash.
 */
export function computeInputHash(row) {
  return sha256Hex(JSON.stringify({ caseId: row.caseId, text: row.text }));
}

/** Order-independent fingerprint of an entire manifest's case identities. */
export function computeManifestIdentity(rows) {
  const fingerprint = rows
    .map((row) => ({ caseId: row.caseId, inputHash: computeInputHash(row) }))
    .sort((a, b) => a.caseId.localeCompare(b.caseId));
  return sha256Hex(JSON.stringify(fingerprint));
}

/**
 * N1: a SEPARATE fingerprint of the full annotated manifest (every field,
 * not just caseId+text) recorded in reports for reproducibility/audit only
 * — unlike {@link computeManifestIdentity}, it is never used to gate
 * prediction reuse, so it changes on an annotation-only edit and that is
 * expected and fine.
 */
export function computeManifestAnnotationHash(rows) {
  const fingerprint = [...rows]
    .sort((a, b) => a.caseId.localeCompare(b.caseId))
    .map((row) => ({ caseId: row.caseId, content: row }));
  return sha256Hex(JSON.stringify(fingerprint));
}

// --- Prediction planning (no-call by default) --------------------------------

export function planPredictions(rows, { baselineSnapshot, candidateTaxonomy, env = process.env }) {
  const specs = buildCategorySpecs(baselineSnapshot, candidateTaxonomy);
  const deployment = resolveDeploymentIdentity(env);
  const candidateHash = sha256Hex(specs.candidate.systemPrompt);
  return rows.map((row) => ({
    caseId: row.caseId,
    inputHash: computeInputHash(row),
    baselineHash: baselineSnapshot.promptHash,
    candidateHash,
    deploymentName: deployment.deploymentName,
    apiVersion: deployment.apiVersion,
    clippedChars: Math.min(String(row.text ?? '').trim().length, MAX_INPUT_CHARS),
    settings: GENERATION_SETTINGS,
    minimumConfidence: MINIMUM_CONFIDENCE,
    invokeTimeoutMs: INVOKE_TIMEOUT_MS,
    status: 'planned',
  }));
}

// --- Injectable/mocked prediction execution ----------------------------------

/**
 * Executes `classify(text)` per row for one variant. `classify` is injected
 * so tests never reach a real model: it resolves to `{ rawReason, rawIntent,
 * confidence?, tokens?, timeoutObservable? }` or throws. This records ONLY
 * the raw classifier outcome (N1) — never a caller-context-dependent
 * fallback/effective value, which would freeze at predict time even though
 * `callerContext`/`storedIntents` are annotation fields a manifest can still
 * edit afterward. See {@link computeEffectiveOutcome}, applied at report
 * time against the CURRENT manifest row.
 */
export async function runPredictions(rows, variant, { classify, now = () => Date.now() }) {
  const results = [];
  for (const row of rows) {
    const started = now();
    let outcome;
    try {
      // eslint-disable-next-line no-await-in-loop
      outcome = await classify(row.text);
    } catch (error) {
      outcome = { rawReason: 'error', rawIntent: null, failureDetail: error.name ?? 'Error' };
    }
    const latencyMs = now() - started;
    const rawIntent = outcome?.rawIntent ?? null;
    const rawReason = outcome?.rawReason ?? (rawIntent ? 'ok' : 'unresolved');
    const text = String(row.text ?? '');
    results.push({
      caseId: row.caseId,
      variant,
      inputHash: computeInputHash(row),
      inputChars: text.length,
      clippedChars: Math.min(text.trim().length, MAX_INPUT_CHARS),
      rawReason,
      rawIntent,
      confidence: outcome?.confidence ?? null,
      tokens: outcome?.tokens ?? null,
      latencyMs,
      // I3: whether this call COULD have reported an exact 'timeout' reason
      // at all. Defaults true for hand-built/injected test outcomes; the
      // live production-factory adapter always sets this false, since it
      // collapses every failure (including a real timeout) to `null`.
      timeoutObservable: outcome?.timeoutObservable ?? true,
      fallback: rawIntent === null,
      failureDetail: outcome?.failureDetail ?? null,
    });
  }
  return results;
}

/**
 * N1: derives the CALLER's effective outcome for one case from its raw
 * prediction and the CURRENT manifest row — always recomputed at report
 * time (never cached from predict time), so an annotation-only edit to
 * `callerContext`/`storedIntents` is reflected immediately without forcing
 * a re-prediction. `create` defaults an unresolved result to Informational;
 * `reclassify` reports the canonical stored-intents set verbatim
 * (0, 1, or many — never flattened to an invented single value).
 */
export function computeEffectiveOutcome(row, prediction) {
  const rawIntent = prediction?.rawIntent ?? null;
  if (rawIntent !== null) {
    return { fallbackKind: 'none', effectiveIntent: rawIntent, retainedValues: null };
  }
  if (row.callerContext === 'reclassify') {
    const retainedValues = canonicalStoredIntents(row);
    return {
      fallbackKind: 'retained',
      effectiveIntent: retainedValues.length === 1 ? retainedValues[0] : null,
      retainedValues,
    };
  }
  return { fallbackKind: 'default_informational', effectiveIntent: 'Informational', retainedValues: null };
}

export function indexPredictions(predictions) {
  return new Map(predictions.map((prediction) => [prediction.caseId, prediction]));
}

// --- Metrics ------------------------------------------------------------

/**
 * Correct Commercial predictions / annotated provider-request cases that are
 * self-directed naming/listing/identification. A personal recommend-for-me
 * provider ask (`PROVIDER_PERSONAL_RECOMMEND`) stays Task and is excluded
 * from this denominator entirely. An unresolved (null) prediction counts
 * against recall rather than being excluded.
 */
export function computeProviderCommercialRecall(rows, predictions) {
  const byCase = indexPredictions(predictions);
  const eligible = rows.filter((row) => row.rule === RULE.PROVIDER_SELF_DIRECTED);
  if (eligible.length === 0) {
    return {
      status: 'not_evaluated', numerator: 0, denominator: 0, value: null,
    };
  }
  const correct = eligible.filter((row) => byCase.get(row.caseId)?.rawIntent === 'Commercial').length;
  return {
    status: 'evaluated', numerator: correct, denominator: eligible.length, value: correct / eligible.length,
  };
}

/**
 * Correct Informational / predicted-Informational cases drawn ONLY from
 * `goldSource === 'expert'` rows with a declared `goldIntent` (I6) — stored
 * labels/confidence and a bare `storedSource === 'config'` never qualify as
 * gold, and a missing gold value is `not_evaluated`, never scored wrong.
 */
export function computeInformationalPrecision(rows, predictions) {
  const byCase = indexPredictions(predictions);
  const predictedInformational = rows.filter((row) => (
    row.goldSource === 'expert' && row.goldIntent != null
      && byCase.get(row.caseId)?.rawIntent === 'Informational'
  ));
  if (predictedInformational.length === 0) {
    return {
      status: 'not_evaluated', numerator: 0, denominator: 0, value: null,
    };
  }
  const correct = predictedInformational.filter((row) => row.goldIntent === 'Informational').length;
  return {
    status: 'evaluated',
    numerator: correct,
    denominator: predictedInformational.length,
    value: correct / predictedInformational.length,
  };
}

/**
 * Sum of the modal VALID (non-null) raw-intent count per predefined
 * equivalent-template group, divided by all group rows. Nulls never become
 * the modal label. Boundary contrast pairs (`pairId`) are a different
 * dimension and are never treated as a template group. A single-row group
 * measures no equivalence, so only groups of at least
 * {@link MIN_TEMPLATE_GROUP_ROWS} rows are scored; the rest are counted as
 * excluded.
 */
export function computeTemplateConsistency(rows, predictions) {
  const byCase = indexPredictions(predictions);
  const groups = new Map();
  const grouped = rows.filter((candidateRow) => candidateRow.templateGroup && !candidateRow.pairId);
  for (const row of grouped) {
    if (!groups.has(row.templateGroup)) {
      groups.set(row.templateGroup, []);
    }
    groups.get(row.templateGroup).push(row);
  }
  const supported = [...groups.values()]
    .filter((groupRows) => groupRows.length >= MIN_TEMPLATE_GROUP_ROWS);
  const scoredRowCount = supported.reduce((sum, groupRows) => sum + groupRows.length, 0);
  const support = {
    supportedGroupCount: supported.length,
    excludedSingletonRows: grouped.length - scoredRowCount,
  };
  if (supported.length === 0) {
    return {
      status: 'not_evaluated', numerator: 0, denominator: 0, value: null, ...support,
    };
  }
  let numerator = 0;
  let denominator = 0;
  for (const groupRows of supported) {
    denominator += groupRows.length;
    const counts = new Map();
    const groupIntents = groupRows
      .map((groupRow) => byCase.get(groupRow.caseId)?.rawIntent)
      .filter(Boolean);
    for (const intent of groupIntents) {
      counts.set(intent, (counts.get(intent) ?? 0) + 1);
    }
    numerator += counts.size > 0 ? Math.max(...counts.values()) : 0;
  }
  return {
    status: 'evaluated', numerator, denominator, value: numerator / denominator, ...support,
  };
}

/**
 * I3: runtime-budget stats that never present an unmeasurable value as
 * measured. `timeoutsObserved` is `null` (unavailable) when NONE of the
 * predictions could have reported an exact `'timeout'` reason at all (the
 * live production-factory path collapses every failure to `null`, so it is
 * NEVER observable there) — only counted among predictions that actually
 * COULD distinguish it. `timeoutsInferred` is a separately-labelled
 * heuristic (null result whose latency reached the invoke budget), always
 * computable regardless of observability. Tokens are reported with an
 * explicit availability flag rather than a fabricated 0/null average.
 * Input/clipped character lengths get their own aggregates. Percentiles use
 * nearest-rank (not `floor`), so a 2-sample p50 isn't always the maximum.
 */
export function computeLatencyStats(predictions) {
  const latencies = predictions
    .map((prediction) => prediction.latencyMs)
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b);
  const percentile = (p) => {
    if (latencies.length === 0) {
      return null;
    }
    const index = Math.min(latencies.length - 1, Math.max(0, Math.ceil(p * latencies.length) - 1));
    return latencies[index];
  };
  const observable = predictions.filter((prediction) => prediction.timeoutObservable !== false);
  const timeoutsObserved = observable.length > 0
    ? observable.filter((prediction) => prediction.rawReason === 'timeout').length
    : null;
  const timeoutsInferred = predictions.filter((prediction) => (
    prediction.rawReason !== 'timeout'
      && prediction.rawIntent === null
      && Number.isFinite(prediction.latencyMs)
      && prediction.latencyMs >= INVOKE_TIMEOUT_MS
  )).length;
  const tokenValues = predictions
    .map((prediction) => prediction.tokens)
    .filter((value) => Number.isFinite(value));
  const aggregate = (values) => (values.length === 0 ? { mean: null, max: null } : {
    mean: values.reduce((sum, value) => sum + value, 0) / values.length,
    max: Math.max(...values),
  });
  const inputChars = predictions.map((prediction) => prediction.inputChars).filter(Number.isFinite);
  const clippedChars = predictions
    .map((prediction) => prediction.clippedChars)
    .filter(Number.isFinite);
  const clippedCount = predictions.filter((prediction) => (
    Number.isFinite(prediction.inputChars) && Number.isFinite(prediction.clippedChars)
      && prediction.clippedChars < prediction.inputChars
  )).length;
  return {
    count: predictions.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    timeoutsObserved,
    timeoutsInferred,
    fallbacks: predictions.filter((prediction) => prediction.fallback === true).length,
    tokens: {
      available: tokenValues.length > 0,
      mean: tokenValues.length > 0
        ? tokenValues.reduce((sum, value) => sum + value, 0) / tokenValues.length
        : null,
    },
    inputChars: aggregate(inputChars),
    clippedChars: { ...aggregate(clippedChars), clippedCount },
  };
}

function numericDelta(baselineValue, candidateValue) {
  return Number.isFinite(baselineValue) && Number.isFinite(candidateValue)
    ? candidateValue - baselineValue
    : null;
}

/**
 * I3: candidate-minus-baseline deltas for the budget/latency diagnostics the
 * report surfaces side by side.
 */
export function computeBudgetDelta(baselineLatency, candidateLatency, systemPromptChars) {
  return {
    p50Delta: numericDelta(baselineLatency?.p50, candidateLatency?.p50),
    p95Delta: numericDelta(baselineLatency?.p95, candidateLatency?.p95),
    timeoutsInferredDelta: numericDelta(
      baselineLatency?.timeoutsInferred,
      candidateLatency?.timeoutsInferred,
    ),
    systemPromptCharsDelta: systemPromptChars
      ? numericDelta(systemPromptChars.baseline, systemPromptChars.candidate)
      : null,
  };
}

/**
 * N1: aggregate fallback-effect counts, derived from the CURRENT manifest
 * rows (never from frozen predict-time values), kept apart from raw
 * null/failure counts.
 */
export function computeFallbackStats(rows, predictions) {
  const byCase = indexPredictions(predictions);
  const counts = { none: 0, retained: 0, default_informational: 0 };
  const predictedRows = rows.filter((row) => byCase.has(row.caseId));
  for (const row of predictedRows) {
    const { fallbackKind } = computeEffectiveOutcome(row, byCase.get(row.caseId));
    counts[fallbackKind] = (counts[fallbackKind] ?? 0) + 1;
  }
  return { ...counts, total: rows.length };
}

/**
 * I7: lists calibration-set cases whose raw intent moved between baseline
 * and candidate. A change with a non-empty `adjudication` note is explained;
 * anything else is unexplained and must gate the report away from a pass.
 */
export function computeCalibrationChanges(rows, baselinePredictions, candidatePredictions) {
  const baselineByCase = indexPredictions(baselinePredictions);
  const candidateByCase = indexPredictions(candidatePredictions);
  const changedCaseIds = [];
  const unexplainedCaseIds = [];
  for (const row of rows.filter((candidateRow) => candidateRow.calibrationSet === true)) {
    const before = baselineByCase.get(row.caseId)?.rawIntent ?? null;
    const after = candidateByCase.get(row.caseId)?.rawIntent ?? null;
    if (before !== after) {
      changedCaseIds.push(row.caseId);
      if (!hasText(row.adjudication)) {
        unexplainedCaseIds.push(row.caseId);
      }
    }
  }
  return { changedCaseIds, unexplainedCaseIds, unexplainedCount: unexplainedCaseIds.length };
}

/**
 * N1: the transition's "stored" label uses the SAME canonical set the
 * retained-label effect reads.
 */
function storedLabel(row) {
  const values = canonicalStoredIntents(row);
  if (values.length === 0) {
    return 'none';
  }
  if (values.length === 1) {
    return values[0];
  }
  return `multiple(${[...values].sort().join(',')})`;
}

function transitionKey(row, current, candidate) {
  return `${storedLabel(row)}->${current ?? 'null'}->${candidate ?? 'null'}`;
}

/**
 * Reports stored -> current(baseline) -> candidate transitions per library,
 * language, industry, and in aggregate.
 */
export function computeTransitions(rows, predictionsByVariant) {
  const baselineByCase = indexPredictions(predictionsByVariant.baseline ?? []);
  const candidateByCase = indexPredictions(predictionsByVariant.candidate ?? []);
  const dims = ['libraryId', 'language', 'industry'];
  const makeBucket = () => ({ total: 0, transitions: {} });
  const aggregate = makeBucket();
  const breakdown = Object.fromEntries(dims.map((dim) => [dim, {}]));
  for (const row of rows) {
    const current = baselineByCase.get(row.caseId)?.rawIntent ?? null;
    const candidate = candidateByCase.get(row.caseId)?.rawIntent ?? null;
    const key = transitionKey(row, current, candidate);
    aggregate.total += 1;
    aggregate.transitions[key] = (aggregate.transitions[key] ?? 0) + 1;
    for (const dim of dims) {
      const dimKey = row[dim];
      breakdown[dim][dimKey] ??= makeBucket();
      breakdown[dim][dimKey].total += 1;
      breakdown[dim][dimKey].transitions[key] = (breakdown[dim][dimKey].transitions[key] ?? 0) + 1;
    }
  }
  return { aggregate, breakdown };
}

// --- Card-effect replay (read-only existing UI scorer; never a 2nd scorer) --

/**
 * Scores each prediction as its caller would write it (`computeEffectiveOutcome`). The scorer
 * takes one `userIntent` per prompt, so a retained set of several intents is counted rather
 * than reduced to one of them.
 */
function scorerRowsFor(mappableRows, predictionsByCase) {
  let multiRetained = 0;
  const rows = mappableRows.map((row) => {
    const prediction = predictionsByCase.get(row.caseId);
    const outcome = prediction ? computeEffectiveOutcome(row, prediction) : null;
    if ((outcome?.retainedValues?.length ?? 0) > 1) {
      multiRetained += 1;
    }
    return {
      prompt_topic: row.topic,
      primary_intent: row.primaryIntent,
      volume: Number.isFinite(row.volume) ? row.volume : 0,
      userIntent: outcome?.effectiveIntent ?? null,
    };
  });
  return { rows, multiRetained };
}

function redactTopicNames(stats) {
  if (!stats || !Array.isArray(stats.topics)) {
    return stats;
  }
  return {
    ...stats,
    topics: stats.topics.map(({ topic: _, ...rest }) => rest),
  };
}

/**
 * I1: replays each variant's OWN predictions through the existing read-only
 * `project-elmo-ui` scorer (`srTopicIntentAlignment.ts`'s `buildTopicRows` +
 * `computeTopicAlignment`), in the scorer's real input shape
 * (`prompt_topic`/`primary_intent`/`volume`/`userIntent`) — never the bare
 * manifest rows, and never a second re-implementation of its math. Honestly
 * `blocked` (never a false `ok`) when the manifest carries no topic metadata,
 * the scorer can't be imported, or a variant scores zero topics. Topic names
 * are stripped from the returned stats before they ever reach a report.
 *
 * Every result records the operator-attested UI source path and revision
 * (null when not supplied) and, once the module is read, the SHA-256 of the
 * compiled module. Nothing here proves the module was compiled from that source.
 *
 * @param {string} utilPath - path to the compiled scorer module.
 * @param {object[]} rows - manifest rows.
 * @param {{baseline?: object[], candidate?: object[]}} [predictionsByVariant]
 * @param {{sourcePath?: string, sourceRevision?: string}} [provenance]
 */
export async function replayCardEffect(utilPath, rows, predictionsByVariant = {}, provenance = {}) {
  const source = {
    sourcePath: hasText(provenance.sourcePath) ? provenance.sourcePath : null,
    sourceRevision: hasText(provenance.sourceRevision) ? provenance.sourceRevision : null,
  };
  const blocked = (reason, scorerContentHash) => ({
    status: 'blocked', reason, ...source, ...(scorerContentHash ? { scorerContentHash } : {}),
  });
  if (!hasText(utilPath)) {
    return blocked('card-effect scorer path not configured');
  }
  const mappable = rows.filter((row) => hasText(row.topic) && hasText(row.primaryIntent));
  if (mappable.length === 0) {
    return blocked('manifest rows lack topic/primaryIntent card-effect metadata');
  }
  let content;
  try {
    content = readFileSync(utilPath);
  } catch (error) {
    return blocked(`scorer not readable: ${error.code ?? error.message}`);
  }
  const scorerContentHash = sha256Hex(content);
  if (!/\.(mjs|js|cjs)$/.test(utilPath)) {
    return blocked(`unsupported module type for direct import: ${utilPath}`, scorerContentHash);
  }
  let mod;
  try {
    mod = await import(pathToFileURL(utilPath).href);
  } catch (error) {
    return blocked(`scorer import failed: ${error.message}`, scorerContentHash);
  }
  if (typeof mod.buildTopicRows !== 'function' || typeof mod.computeTopicAlignment !== 'function') {
    return blocked('scorer missing expected exports (buildTopicRows/computeTopicAlignment)', scorerContentHash);
  }
  const statsByVariant = {};
  try {
    for (const variant of ['baseline', 'candidate']) {
      const predictionsByCase = indexPredictions(predictionsByVariant[variant] ?? []);
      const { rows: scorerRows, multiRetained } = scorerRowsFor(mappable, predictionsByCase);
      if (multiRetained > 0) {
        return blocked(
          `${multiRetained} unresolved row(s) for variant ${variant} keep several retained intents the scorer cannot represent`,
          scorerContentHash,
        );
      }
      const stats = mod.computeTopicAlignment(mod.buildTopicRows(scorerRows));
      if (Array.isArray(stats?.topics) && stats.topics.length === 0) {
        return blocked(`no scorable topics for variant ${variant}`, scorerContentHash);
      }
      statsByVariant[variant] = redactTopicNames(stats);
    }
  } catch (error) {
    return blocked(`scorer execution failed: ${error.message}`, scorerContentHash);
  }
  return {
    status: 'ok', scorerContentHash, ...source, stats: statsByVariant,
  };
}

// --- I2: predict -> report handoff -----------------------------------------

/**
 * Validates a unified live-predict artifact against the CURRENT manifest and
 * returns its header plus both variants' prediction arrays. Refuses (never
 * silently drops data) on: a header that no longer matches the manifest's
 * case identity (text/caseId changed — re-run predict), a variant array that
 * doesn't cover exactly the manifest's caseIds, a duplicate caseId, a
 * mismatched `variant` field, a non-canonical `rawIntent`, or settings that
 * diverged from the approved contract. An annotation-only manifest edit
 * (adding `goldIntent`, `rule`, `calibrationSet`, ...) never triggers a
 * refusal, because the identity hash it is checked against excludes
 * annotation fields by construction.
 */
export function loadPredictionsArtifact(artifactOrPath, rows) {
  let artifact = artifactOrPath;
  if (typeof artifactOrPath === 'string') {
    let raw;
    try {
      raw = readFileSync(artifactOrPath, 'utf8');
    } catch (error) {
      throw new EvalError(`Predictions artifact not readable: ${error.code ?? error.message}`);
    }
    try {
      artifact = JSON.parse(raw);
    } catch {
      throw new EvalError('Predictions artifact is not valid JSON');
    }
  }
  requireCondition(artifact?.mode === 'live', 'Predictions artifact must have mode "live"');
  const headerFields = [
    'manifestHash', 'baselineHash', 'candidateHash', 'deploymentName', 'apiVersion',
    'settings', 'minimumConfidence', 'invokeTimeoutMs',
  ];
  for (const field of headerFields) {
    requireCondition(field in artifact, `Predictions artifact missing header field: ${field}`);
  }
  const { settings } = artifact;
  requireCondition(
    settings?.temperature === GENERATION_SETTINGS.temperature
      && settings?.maxTokens === GENERATION_SETTINGS.maxTokens
      && settings?.responseFormat === GENERATION_SETTINGS.responseFormat
      && settings?.maxInputChars === GENERATION_SETTINGS.maxInputChars,
    'Predictions artifact settings diverged from the approved contract',
  );
  requireCondition(
    artifact.minimumConfidence === MINIMUM_CONFIDENCE
      && artifact.invokeTimeoutMs === INVOKE_TIMEOUT_MS,
    'Predictions artifact confidence floor/timeout diverged from the approved budget',
  );
  const currentIdentity = computeManifestIdentity(rows);
  requireCondition(
    artifact.manifestHash === currentIdentity,
    "Predictions artifact no longer matches the evaluated manifest's case identity (text/caseId changed) — re-run predict",
  );
  const manifestCaseIds = new Set(rows.map((row) => row.caseId));
  const validated = {};
  for (const variant of ['baseline', 'candidate']) {
    const list = artifact[variant];
    requireCondition(Array.isArray(list), `Predictions artifact missing a ${variant} array`);
    const seen = new Set();
    for (const prediction of list) {
      requireCondition(
        prediction.variant === variant,
        `Predictions artifact has a ${variant}-array entry with variant "${prediction.variant}"`,
      );
      requireCondition(
        !seen.has(prediction.caseId),
        `Predictions artifact has a duplicate caseId in ${variant}: ${prediction.caseId}`,
      );
      seen.add(prediction.caseId);
      requireCondition(
        prediction.rawIntent === null || INTENT_VALUES.includes(prediction.rawIntent),
        `Predictions artifact has a non-canonical rawIntent in ${variant}: ${prediction.rawIntent}`,
      );
    }
    requireCondition(
      seen.size === manifestCaseIds.size && [...manifestCaseIds].every((id) => seen.has(id)),
      `Predictions artifact's ${variant} array does not cover exactly the evaluated manifest's caseIds`,
    );
    validated[variant] = list;
  }
  return {
    header: {
      manifestHash: artifact.manifestHash,
      baselineHash: artifact.baselineHash,
      candidateHash: artifact.candidateHash,
      deploymentName: artifact.deploymentName,
      apiVersion: artifact.apiVersion,
      settings: artifact.settings,
      minimumConfidence: artifact.minimumConfidence,
      invokeTimeoutMs: artifact.invokeTimeoutMs,
      systemPromptChars: artifact.systemPromptChars ?? null,
    },
    baseline: validated.baseline,
    candidate: validated.candidate,
  };
}

// --- I8: private artifacts ---------------------------------------------------

/** Outside-git check mirroring `scripts/serenity-retype-repair.mjs`'s state-directory guard. */
function assertOutsideGitRepository(directory) {
  const gitEnv = { ...process.env, LC_ALL: 'C' };
  for (const key of Object.keys(gitEnv)) {
    if (key.startsWith('GIT_')) {
      delete gitEnv[key];
    }
  }
  gitEnv.GIT_DISCOVERY_ACROSS_FILESYSTEM = '1';
  const repository = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: directory, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'],
  });
  requireCondition(!repository.error, `Git artifact-directory check failed: ${repository.error?.code}`);
  requireCondition(
    repository.status === 128 && repository.stderr.toString().includes('not a git repository'),
    'Artifact directory must be outside a Git repository',
  );
}

/**
 * I8: walks up from `dir` to the nearest path segment that actually exists,
 * so the outside-Git check can run BEFORE anything is created — a refused
 * in-repo `--out` must never leave a newly-created directory behind.
 */
function nearestExistingAncestor(dir) {
  let current = dir;
  for (;;) {
    if (existsSync(current)) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return current;
    }
    current = parent;
  }
}

/** I8: the artifact filename must be a bare name — never a path that could escape `dir`. */
function assertFilenameContainment(name) {
  requireCondition(
    typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' && !name.includes('/'),
    'Artifact filename must be a simple name contained within the output directory',
  );
}

/** Owner-write permission bit (0o200), read without bitwise operators. */
function isOwnerWritable(mode) {
  return Math.floor((mode % 0o1000) / 0o200) % 2 === 1;
}

/**
 * `lstat`s a path, treating a missing path (ENOENT) as `null` — never
 * `existsSync`, which follows symlinks.
 */
function inspectPath(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    requireCondition(error.code === 'ENOENT', `Unable to inspect path: ${error.code ?? error.message}`);
    return null;
  }
}

/**
 * I8: the target-file safety checks, shared verbatim between the preflight
 * (before any paid work) and the final write (which revalidates — this is
 * current-state preflight, not a guarantee against a later disk-full/
 * permissions race, and not a generic transactional filesystem framework).
 * Refuses: a symlink (including a dangling one), an existing directory at
 * that name, a regular file not owned by this process, or an owned regular
 * file that isn't owner-writable.
 */
function validateTarget(existing) {
  if (existing === null) {
    return;
  }
  requireCondition(
    !existing.isSymbolicLink(),
    'Refusing to write through a symlinked artifact path (including dangling symlinks)',
  );
  requireCondition(
    !existing.isDirectory(),
    'Refusing to use an artifact path that is already a directory',
  );
  requireCondition(
    existing.isFile() && existing.uid === process.getuid(),
    'Refusing to overwrite an unsafe existing artifact path',
  );
  requireCondition(
    isOwnerWritable(existing.mode),
    'Refusing to overwrite an unwritable existing artifact path',
  );
}

/**
 * I8: validates an `--out` directory AND its selected artifact filename are
 * safe BEFORE any paid work (classifier construction / model calls) — not
 * only at write time. Ensures/creates an owned, private (0700) directory
 * (never arbitrarily chmod-ing a pre-existing one) only AFTER the
 * outside-Git check (from the nearest EXISTING ancestor) passes, so a
 * refused in-repo `--out` never leaves a new directory behind. Also
 * validates the actual target file for the artifact that will eventually be
 * written there (`predict-live.json` vs `predict-plan.json`, etc.) —
 * {@link validateTarget} — so a dangling symlink or foreign-owned file at
 * that exact name is refused up front too.
 */
export function preflightPrivateOutput(dir, name) {
  requireCondition(isAbsolute(dir), 'Artifact directory must be absolute');
  assertOutsideGitRepository(nearestExistingAncestor(dir));
  assertFilenameContainment(name);
  // lstat, never existsSync: a dangling symlink AT `dir` itself exists as a
  // directory entry (mkdirSync would fail EEXIST), but existsSync follows it
  // and reports "doesn't exist", which would otherwise fall through to the
  // mkdir branch and surface a confusing EEXIST instead of this refusal.
  const dirStat = inspectPath(dir);
  if (dirStat) {
    requireCondition(
      !dirStat.isSymbolicLink(),
      'Refusing to use an --out path that is a symlink (including a dangling symlink)',
    );
    requireCondition(
      dirStat.isDirectory() && dirStat.uid === process.getuid()
        && (dirStat.mode % 0o1000) === 0o700,
      'Refusing to use an existing --out path that is not already a private (0700), owned directory',
    );
  } else {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new EvalError(
        `Refusing --out: its directory could not be created or is not writable (${error.code ?? error.message})`,
      );
    }
    const created = lstatSync(dir);
    requireCondition(
      created.isDirectory() && !created.isSymbolicLink() && (created.mode % 0o1000) === 0o700,
      'Created --out directory did not end up private (0700) — check umask',
    );
  }
  validateTarget(inspectPath(resolve(dir, name)));
}

/**
 * Writes a local private report: reuses {@link preflightPrivateOutput} for
 * every safety check (never duplicated, including at this final write), and
 * only ever overwrites a regular file it already owns.
 */
export function writePrivateArtifact(dir, name, data) {
  preflightPrivateOutput(dir, name);
  const target = resolve(dir, name);
  const existing = inspectPath(target);
  const body = JSON.stringify(data, null, 2);
  if (existing === null) {
    writeFileSync(target, body, { mode: 0o600, flag: 'wx' });
  } else {
    writeFileSync(target, body, { mode: 0o600 });
  }
  chmodSync(target, 0o600);
  return target;
}

// --- CLI ------------------------------------------------------------------

export function parseOptions(argv) {
  const [command, ...rest] = argv;
  requireCondition(
    ['validate', 'predict', 'report'].includes(command),
    'Command must be one of: validate, predict, report',
  );
  const { values } = parseArgs({
    args: rest,
    options: {
      manifest: { type: 'string' },
      examples: { type: 'string' },
      out: { type: 'string' },
      'baseline-snapshot': { type: 'string' },
      predictions: { type: 'string' },
      'card-effect-util': { type: 'string' },
      'card-effect-source-path': { type: 'string' },
      'card-effect-source-revision': { type: 'string' },
      'confirm-live': { type: 'boolean', default: false },
      'operator-approved': { type: 'boolean', default: false },
    },
  });
  requireCondition(hasText(values.manifest), '--manifest is required');
  requireCondition(hasText(values.out), '--out is required');
  requireCondition(isAbsolute(values.out), '--out must be an absolute path');
  if (command === 'predict') {
    requireCondition(hasText(values['baseline-snapshot']), '--baseline-snapshot is required for predict');
  }
  if (command === 'report') {
    requireCondition(hasText(values.predictions), 'report requires --predictions');
  }
  return { command, values };
}

const defaultCandidateTaxonomy = Object.freeze({
  SERENITY_INTENT_CATEGORY_SPEC, SERENITY_INTENT_EXAMPLES, createIntentClassifier,
});

function assessCandidateLeakage(rows, values, candidateTaxonomy) {
  const supplied = hasText(values.examples) ? loadExamples(values.examples) : null;
  return assessLeakage(rows, candidateTaxonomy.SERENITY_INTENT_EXAMPLES, supplied);
}

/**
 * The real live-adapter contract: wraps the production `createIntentClassifier`
 * factory into the `runPredictions`-shaped `classify` function. Exported so
 * I3's "exact vs inferred timeout" behavior can be tested against THIS
 * adapter directly (with an injected taxonomy — never a real model/network
 * call), not only against a hand-written `rawReason: 'timeout'` fixture.
 * `timeoutObservable` is always `false` here: the production factory
 * collapses a real timeout and every other failure to the same bare `null`
 * (`src/support/intent-classifier.js`), so this path can never report an
 * exact timeout count — only `computeLatencyStats`'s separate
 * `timeoutsInferred` heuristic applies.
 */
export function makeLiveClassify(context, categorySpec, candidateTaxonomy) {
  const classify = candidateTaxonomy.createIntentClassifier(context, categorySpec);
  return async (text) => {
    if (!classify) {
      return { rawReason: 'not_configured', rawIntent: null, timeoutObservable: false };
    }
    const rawIntent = await classify(text);
    return { rawReason: rawIntent ? 'ok' : 'unresolved', rawIntent, timeoutObservable: false };
  };
}

export async function runValidateCommand(values, {
  candidateTaxonomy = defaultCandidateTaxonomy,
} = {}) {
  const rows = loadManifest(values.manifest);
  const manifestResult = validateManifest(rows);
  // Row errors are reported; coverage and leakage read only rows that are objects.
  const objectRows = rows.filter((row) => row !== null && typeof row === 'object');
  const coverage = computeCoverage(objectRows);
  const leakage = assessCandidateLeakage(objectRows, values, candidateTaxonomy);
  const report = {
    ok: manifestResult.ok && coverage.ok && leakage.status === 'checked_clean',
    rowErrors: manifestResult.rowErrors,
    coverage,
    leakage,
  };
  writePrivateArtifact(values.out, 'validate-report.json', report);
  return report;
}

export async function runPredictCommand(values, {
  candidateTaxonomy = defaultCandidateTaxonomy, context = { env: process.env },
} = {}) {
  const rows = loadManifest(values.manifest);
  // I8: ALL input/output preflight precedes any paid work — safe-output
  // checks (directory AND the exact artifact filename for this mode),
  // schema validation, and (for a live run) corpus/leakage eligibility all
  // run before a classifier is ever constructed or called.
  const artifactName = values['confirm-live'] ? 'predict-live.json' : 'predict-plan.json';
  preflightPrivateOutput(values.out, artifactName);
  const manifestResult = validateManifest(rows);
  requireCondition(
    manifestResult.ok,
    `Manifest failed schema validation; refusing to run predictions: ${JSON.stringify(manifestResult.rowErrors)}`,
  );
  const baselineSnapshot = loadBaselineSnapshot(values['baseline-snapshot']);
  const plans = planPredictions(rows, { baselineSnapshot, candidateTaxonomy, env: context.env });
  if (!values['confirm-live']) {
    const report = { mode: 'planned', count: plans.length, plans };
    writePrivateArtifact(values.out, 'predict-plan.json', report);
    return report;
  }
  requireCondition(
    values['operator-approved'] && hasText(context.env.SERENITY_EVAL_OPERATOR_APPROVAL),
    'Live predict requires --confirm-live, --operator-approved, AND a '
      + 'SERENITY_EVAL_OPERATOR_APPROVAL environment value; the script cannot tell who set it',
  );
  const coverage = computeCoverage(rows);
  requireCondition(coverage.ok, 'Corpus failed coverage gates; refusing to run live predictions until it is eligible');
  const leakage = assessCandidateLeakage(rows, values, candidateTaxonomy);
  requireCondition(
    leakage.status !== 'example_set_empty',
    'Candidate few-shot example set is empty; refusing to run live predictions without a leakage check',
  );
  requireCondition(
    leakage.status !== 'example_set_mismatch',
    'Supplied --examples export does not match the candidate few-shot examples; refusing to run live predictions',
  );
  requireCondition(
    leakage.status === 'checked_clean',
    `Manifest leaks ${leakage.caseIds.length} few-shot example case(s); refusing to run live predictions`,
  );
  const specs = buildCategorySpecs(baselineSnapshot, candidateTaxonomy);
  const deployment = resolveDeploymentIdentity(context.env);
  const baselinePredictions = await runPredictions(
    rows,
    'baseline',
    { classify: makeLiveClassify(context, specs.baseline, candidateTaxonomy) },
  );
  const candidatePredictions = await runPredictions(
    rows,
    'candidate',
    { classify: makeLiveClassify(context, specs.candidate, candidateTaxonomy) },
  );
  const report = {
    mode: 'live',
    manifestHash: computeManifestIdentity(rows),
    baselineHash: baselineSnapshot.promptHash,
    candidateHash: sha256Hex(specs.candidate.systemPrompt),
    deploymentName: deployment.deploymentName,
    apiVersion: deployment.apiVersion,
    settings: GENERATION_SETTINGS,
    minimumConfidence: MINIMUM_CONFIDENCE,
    invokeTimeoutMs: INVOKE_TIMEOUT_MS,
    systemPromptChars: {
      baseline: specs.baseline.systemPrompt.length,
      candidate: specs.candidate.systemPrompt.length,
    },
    baseline: baselinePredictions,
    candidate: candidatePredictions,
  };
  writePrivateArtifact(values.out, 'predict-live.json', report);
  return report;
}

function computeAllMetrics(rows, predictions) {
  return {
    providerCommercialRecall: computeProviderCommercialRecall(rows, predictions),
    informationalPrecision: computeInformationalPrecision(rows, predictions),
    templateConsistency: computeTemplateConsistency(rows, predictions),
    latency: computeLatencyStats(predictions),
  };
}

/**
 * N2: a real overall-readiness gate — never a renamed partial-clean flag.
 * `ready` is true ONLY when every required protocol input is both PRESENT
 * (not just an empty/tiny stand-in) and PASSING: eligible corpus, every
 * CANDIDATE-only metric evaluated and at/above its approved target (the
 * baseline is a diagnostic control and is never checked against these),
 * a non-empty, fully-sized calibration reference with zero unexplained
 * changes, a complete expert-gold set, predictions made for the current
 * candidate prompt, and a COMPUTED (not necessarily "Healthy") card-effect
 * replay with its scorer source path and commit revision recorded —
 * availability is required, its internal severity is not.
 */
export function computeReportReadiness({
  eligible, candidateMetrics, calibration, cardEffect, calibrationCaseCount, expertGoldCaseCount,
  candidateHashMatches,
}) {
  const blockers = [];
  if (!eligible) {
    blockers.push('corpus is not eligible (schema/coverage/leakage)');
  }
  if (candidateHashMatches !== true) {
    blockers.push('predictions candidateHash does not match the current candidate system prompt');
  }
  const metricChecks = [
    ['templateConsistency', candidateMetrics.templateConsistency, CANDIDATE_TARGETS.templateConsistency],
    ['providerCommercialRecall', candidateMetrics.providerCommercialRecall, CANDIDATE_TARGETS.providerCommercialRecall],
    ['informationalPrecision', candidateMetrics.informationalPrecision, CANDIDATE_TARGETS.informationalPrecision],
  ];
  for (const [name, metric, target] of metricChecks) {
    if (metric.status !== 'evaluated') {
      blockers.push(`${name} is not evaluated`);
    } else if (metric.value < target) {
      blockers.push(`${name} is below target (${metric.value} < ${target})`);
    }
  }
  if (calibrationCaseCount === 0) {
    blockers.push('calibration reference is empty');
  } else if (calibrationCaseCount < REQUIRED_CALIBRATION_CASES) {
    blockers.push(`calibration reference is incomplete (${calibrationCaseCount}/${REQUIRED_CALIBRATION_CASES})`);
  }
  if (calibration.unexplainedCount > 0) {
    blockers.push(`${calibration.unexplainedCount} unexplained calibration change(s)`);
  }
  if (expertGoldCaseCount < REQUIRED_EXPERT_GOLD_CASES) {
    blockers.push(`expert-labelled gold set is incomplete (${expertGoldCaseCount}/${REQUIRED_EXPERT_GOLD_CASES})`);
  }
  if (cardEffect.status !== 'ok') {
    blockers.push('card-effect replay was not computed');
  } else if (!hasText(cardEffect.sourcePath) || !COMMIT_REVISION.test(cardEffect.sourceRevision ?? '')) {
    blockers.push('card-effect scorer provenance (source path and commit revision) is missing or malformed');
  }
  return { ready: blockers.length === 0, blockers };
}

export async function runReportCommand(values, {
  candidateTaxonomy = defaultCandidateTaxonomy,
} = {}) {
  const rows = loadManifest(values.manifest);
  const nonObject = rows.findIndex((row) => row === null || typeof row !== 'object');
  requireCondition(
    nonObject === -1,
    `Manifest row ${nonObject} is not an object; run validate for the row errors`,
  );
  const manifestResult = validateManifest(rows);
  const coverage = computeCoverage(rows);
  const leakage = assessCandidateLeakage(rows, values, candidateTaxonomy);
  const corpus = { schema: manifestResult, coverage, leakage };
  const eligible = manifestResult.ok && coverage.ok && leakage.status === 'checked_clean';

  const {
    header, baseline: baselinePredictions, candidate: candidatePredictions,
  } = loadPredictionsArtifact(values.predictions, rows);
  const { systemPrompt: currentSystemPrompt } = candidateTaxonomy.SERENITY_INTENT_CATEGORY_SPEC;
  const currentCandidateHash = sha256Hex(currentSystemPrompt);
  const candidateHashMatches = header.candidateHash === currentCandidateHash;

  const metrics = {
    baseline: computeAllMetrics(rows, baselinePredictions),
    candidate: computeAllMetrics(rows, candidatePredictions),
  };
  const predictionsByVariant = { baseline: baselinePredictions, candidate: candidatePredictions };
  const transitions = computeTransitions(rows, predictionsByVariant);
  const fallback = {
    baseline: computeFallbackStats(rows, baselinePredictions),
    candidate: computeFallbackStats(rows, candidatePredictions),
  };
  const calibration = computeCalibrationChanges(rows, baselinePredictions, candidatePredictions);
  const cardEffect = await replayCardEffect(values['card-effect-util'], rows, predictionsByVariant, {
    sourcePath: values['card-effect-source-path'],
    sourceRevision: values['card-effect-source-revision'],
  });
  const budgetDelta = computeBudgetDelta(
    metrics.baseline.latency,
    metrics.candidate.latency,
    header.systemPromptChars,
  );
  const budget = { systemPromptChars: header.systemPromptChars, delta: budgetDelta };
  const calibrationCaseCount = rows.filter((row) => row.calibrationSet === true).length;
  const expertGoldCaseCount = rows.filter((row) => row.goldSource === 'expert' && row.goldIntent != null).length;
  const protocol = {
    calibrationCaseCount,
    requiredCalibrationCases: REQUIRED_CALIBRATION_CASES,
    expertGoldCaseCount,
    requiredExpertGoldCases: REQUIRED_EXPERT_GOLD_CASES,
  };
  const { ready, blockers } = computeReportReadiness({
    eligible,
    candidateMetrics: metrics.candidate,
    calibration,
    cardEffect,
    calibrationCaseCount,
    expertGoldCaseCount,
    candidateHashMatches,
  });

  const report = {
    ready,
    blockers,
    eligible,
    corpus,
    identity: {
      ...header,
      currentCandidateHash,
      candidateHashMatches,
      manifestAnnotationHash: computeManifestAnnotationHash(rows),
    },
    protocol,
    metrics,
    transitions,
    fallback,
    calibration,
    cardEffect,
    budget,
  };
  writePrivateArtifact(values.out, 'eval-report.json', report);
  return report;
}

export async function main() {
  try {
    const { command, values } = parseOptions(process.argv.slice(2));
    const handlers = {
      validate: runValidateCommand, predict: runPredictCommand, report: runReportCommand,
    };
    const result = await handlers[command](values);
    console.log(JSON.stringify({ command, ...result }, null, 2));
  } catch (error) {
    console.error(error instanceof EvalError ? error.message : `serenity-intent-eval failed: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  await main();
}
