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

import { createHash } from 'node:crypto';
import { expect } from 'chai';

import { SERENITY_INTENT_SYSTEM_PROMPT } from '../../../src/support/serenity/intent-taxonomy.js';
import { TAG_IDS } from './fixtures/tag-tree.js';

const MODULE_PATH = '../../../src/support/serenity/intent-reclassification.js';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const INTENT_TAG_IDS = Object.freeze([
  TAG_IDS.intentInformational,
  TAG_IDS.intentTask,
  TAG_IDS.intentCommercial,
  TAG_IDS.intentTransactional,
  TAG_IDS.intentNavigational,
]);

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const BASE_ENV = Object.freeze({
  AZURE_OPEN_AI_API_KEY: 'synthetic-secret-key',
  AZURE_OPEN_AI_API_INSTANCE_NAME: 'synthetic-instance',
  AZURE_OPEN_AI_API_DEPLOYMENT_NAME: 'shared-deployment',
  AZURE_OPEN_AI_API_VERSION: '2024-10-21',
});

describe('serenity intent-reclassification helpers', () => {
  let helpers;
  let loadError;

  before(async () => {
    try {
      helpers = await import(MODULE_PATH);
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND'
        || !String(error.message).includes('intent-reclassification.js')) {
        throw error;
      }
      loadError = error;
    }
  });

  function helper(name) {
    expect(loadError, 'src/support/serenity/intent-reclassification.js is not implemented')
      .to.equal(undefined);
    expect(helpers[name], `${name} export`).to.be.a('function');
    return helpers[name];
  }

  describe('planIntentReplacement', () => {
    it('replaces an old intent and preserves every non-intent tag in order', () => {
      const plan = helper('planIntentReplacement')(
        [TAG_IDS.categoryRunningShoes, TAG_IDS.typeBranded, TAG_IDS.intentInformational],
        INTENT_TAG_IDS,
        TAG_IDS.intentTask,
      );

      expect(plan).to.deep.equal({
        tagIds: [TAG_IDS.categoryRunningShoes, TAG_IDS.typeBranded, TAG_IDS.intentTask],
        writeRequired: true,
      });
    });

    it('collapses several intent values to exactly the desired one', () => {
      const plan = helper('planIntentReplacement')(
        [
          TAG_IDS.intentCommercial,
          TAG_IDS.subCategoryHuman,
          TAG_IDS.intentInformational,
          TAG_IDS.intentTask,
        ],
        INTENT_TAG_IDS,
        TAG_IDS.intentCommercial,
      );

      expect(plan.tagIds).to.deep.equal([TAG_IDS.subCategoryHuman, TAG_IDS.intentCommercial]);
      expect(plan.writeRequired).to.equal(true);
    });

    it('adds the desired intent to a prompt that has none', () => {
      const plan = helper('planIntentReplacement')(
        [TAG_IDS.originHuman, TAG_IDS.sourceConfig],
        INTENT_TAG_IDS,
        TAG_IDS.intentNavigational,
      );

      expect(plan.tagIds)
        .to.deep.equal([TAG_IDS.originHuman, TAG_IDS.sourceConfig, TAG_IDS.intentNavigational]);
      expect(plan.writeRequired).to.equal(true);
    });

    it('needs no write when the desired intent is already the only one, in any order', () => {
      const plan = helper('planIntentReplacement')(
        [TAG_IDS.intentTask, TAG_IDS.categoryRunningShoes],
        INTENT_TAG_IDS,
        TAG_IDS.intentTask,
      );

      expect(plan.writeRequired).to.equal(false);
      expect(plan.tagIds).to.have.members([TAG_IDS.categoryRunningShoes, TAG_IDS.intentTask]);
      expect(plan.tagIds).to.have.lengthOf(2);
    });

    it('requires a write when the current set repeats an id', () => {
      const plan = helper('planIntentReplacement')(
        [TAG_IDS.categoryRunningShoes, TAG_IDS.categoryRunningShoes, TAG_IDS.intentTask],
        INTENT_TAG_IDS,
        TAG_IDS.intentTask,
      );

      expect(plan).to.deep.equal({
        tagIds: [TAG_IDS.categoryRunningShoes, TAG_IDS.intentTask],
        writeRequired: true,
      });
    });

    it('does not mutate its inputs', () => {
      const current = [TAG_IDS.categoryRunningShoes, TAG_IDS.intentInformational];
      const intentIds = [...INTENT_TAG_IDS];

      helper('planIntentReplacement')(current, intentIds, TAG_IDS.intentTask);

      expect(current).to.deep.equal([TAG_IDS.categoryRunningShoes, TAG_IDS.intentInformational]);
      expect(intentIds).to.deep.equal([...INTENT_TAG_IDS]);
    });

    it('fails closed instead of stripping intent without a valid replacement', () => {
      const plan = helper('planIntentReplacement');
      const current = [TAG_IDS.categoryRunningShoes, TAG_IDS.intentInformational];

      expect(() => plan(current, INTENT_TAG_IDS, null)).to.throw();
      expect(() => plan(current, INTENT_TAG_IDS, '')).to.throw();
      expect(() => plan(current, INTENT_TAG_IDS, TAG_IDS.categoryRunningShoes)).to.throw();
      expect(() => plan(current, [], TAG_IDS.intentTask)).to.throw();
    });

    it('refuses id-less tag entries rather than dropping them', () => {
      const plan = helper('planIntentReplacement');

      expect(() => plan([TAG_IDS.categoryRunningShoes, null], INTENT_TAG_IDS, TAG_IDS.intentTask))
        .to.throw();
      expect(() => plan([''], INTENT_TAG_IDS, TAG_IDS.intentTask)).to.throw();
      expect(() => plan([{ name: 'x' }], INTENT_TAG_IDS, TAG_IDS.intentTask)).to.throw();
      expect(() => plan('not-an-array', INTENT_TAG_IDS, TAG_IDS.intentTask)).to.throw();
    });
  });

  describe('classifierIdentity', () => {
    it('hashes the deployed Serenity system prompt as UTF-8', () => {
      const identity = helper('classifierIdentity')(BASE_ENV);

      expect(identity.classifierHash).to.equal(sha256(SERENITY_INTENT_SYSTEM_PROMPT));
    });

    it('records the classifier-scoped deployment override and fixed generation settings', () => {
      const identity = helper('classifierIdentity')({
        ...BASE_ENV,
        PROMPT_INTENT_CLASSIFICATION_DEPLOYMENT_NAME: 'classifier-deployment',
      });

      expect(identity.deploymentName).to.equal('classifier-deployment');
      expect(identity.apiVersion).to.equal('2024-10-21');
      expect(identity.settings).to.include({ temperature: 0, maxTokens: 150 });
    });

    it('changes its decision key when the instance, deployment or API version changes', () => {
      const classifierIdentity = helper('classifierIdentity');
      const base = classifierIdentity(BASE_ENV);

      expect(classifierIdentity({ ...BASE_ENV }).key).to.equal(base.key);
      expect(classifierIdentity({ ...BASE_ENV, AZURE_OPEN_AI_API_INSTANCE_NAME: 'other' }).key)
        .to.not.equal(base.key);
      expect(classifierIdentity({ ...BASE_ENV, AZURE_OPEN_AI_API_DEPLOYMENT_NAME: 'other' }).key)
        .to.not.equal(base.key);
      expect(classifierIdentity({ ...BASE_ENV, AZURE_OPEN_AI_API_VERSION: '2025-01-01' }).key)
        .to.not.equal(base.key);
    });

    it('records the background timeout without changing the prompt hash', () => {
      const identity = helper('classifierIdentity')(BASE_ENV);
      expect(identity.classifierHash).to.equal(sha256(SERENITY_INTENT_SYSTEM_PROMPT));
      expect(identity.settings).to.deep.equal({
        temperature: 0,
        maxTokens: 150,
        responseFormat: 'json_object',
        maxInputChars: 2000,
        invokeTimeoutMs: 10000,
        minConfidence: 0.5,
      });
      expect(Object.isFrozen(identity.settings)).to.equal(true);
      const identityFields = {
        classifierHash: identity.classifierHash,
        instanceName: identity.instanceName,
        deploymentName: identity.deploymentName,
        apiVersion: identity.apiVersion,
      };
      expect(identity.key).to.equal(sha256(JSON.stringify({
        ...identityFields,
        settings: identity.settings,
      })));
      expect(identity.key).to.not.equal(sha256(JSON.stringify({
        ...identityFields,
        settings: { ...identity.settings, invokeTimeoutMs: 3000 },
      })));
    });

    it('never includes credentials in the identity', () => {
      const classifierIdentity = helper('classifierIdentity');
      const identity = classifierIdentity(BASE_ENV);

      expect(JSON.stringify(identity)).to.not.include('synthetic-secret-key');
      expect(classifierIdentity({ ...BASE_ENV, AZURE_OPEN_AI_API_KEY: 'rotated-secret' }).key)
        .to.equal(identity.key);
    });

    it('reports a missing deployment rather than inventing one', () => {
      const identity = helper('classifierIdentity')({});

      expect(identity.deploymentName).to.equal(null);
    });
  });

  describe('hashPromptText', () => {
    it('hashes the exact prompt text', () => {
      const hashPromptText = helper('hashPromptText');

      expect(hashPromptText('Which banks offer savings accounts?'))
        .to.equal(sha256('Which banks offer savings accounts?'));
      expect(hashPromptText('Which banks offer savings accounts? '))
        .to.not.equal(hashPromptText('Which banks offer savings accounts?'));
    });
  });

  describe('inventoryIdentity', () => {
    const prompts = [
      { id: 'prompt-b', name: 'How does a savings account work?' },
      { id: 'prompt-a', name: 'Which banks offer savings accounts?' },
    ];

    it('identifies prompt ids and texts independent of listing order and tags', () => {
      const inventoryIdentity = helper('inventoryIdentity');

      expect(inventoryIdentity([...prompts].reverse())).to.equal(inventoryIdentity(prompts));
      expect(inventoryIdentity(prompts.map((prompt) => ({ ...prompt, tags: [{ id: 'x' }] }))))
        .to.equal(inventoryIdentity(prompts));
    });

    it('changes when a prompt is added, removed or edited', () => {
      const inventoryIdentity = helper('inventoryIdentity');
      const identity = inventoryIdentity(prompts);

      expect(inventoryIdentity([...prompts, { id: 'prompt-c', name: 'Open an account' }]))
        .to.not.equal(identity);
      expect(inventoryIdentity(prompts.slice(1))).to.not.equal(identity);
      expect(inventoryIdentity([{ ...prompts[0], name: 'Edited text' }, prompts[1]]))
        .to.not.equal(identity);
    });
  });

  describe('reclassificationJobId', () => {
    it('derives a stable UUID per run and hop', () => {
      const reclassificationJobId = helper('reclassificationJobId');
      const first = reclassificationJobId('run-2026-10-27', 0);

      expect(first).to.match(UUID);
      expect(reclassificationJobId('run-2026-10-27', 0)).to.equal(first);
      expect(reclassificationJobId('run-2026-10-27', 1)).to.not.equal(first);
      expect(reclassificationJobId('run-2026-10-28', 0)).to.not.equal(first);
    });
  });
});
