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

import { ELEMENT_IDS } from '../../../src/support/elements/element-ids.js';

// Raw Semrush Element bodies for the AI Rankings Elements and the shared filter Elements,
// keyed by Element id. The service unit tests and the OpenAPI contract test run them
// through the real Elements service, so a normalizer change is checked against the schemas.
// Callers must structuredClone a body before handing it out.
const kpi = (main, secondary) => ({
  blocks: {
    firstSectionMainValue: [{ firstSectionMainValue: main }],
    firstSectionSecondaryValue: [{ firstSectionSecondaryValue: secondary }],
  },
});

export const AI_RANKINGS_ELEMENT_RESPONSES = Object.freeze({
  [ELEMENT_IDS.AI_RANKINGS_SHARE_OF_VOICE]: kpi(0.4, 0.3),
  [ELEMENT_IDS.AI_RANKINGS_BRAND_VISIBILITY]: kpi(0.6, 0.5),
  [ELEMENT_IDS.AI_RANKINGS_MENTIONS]: {
    blocks: {
      ...kpi(120, 100).blocks,
      secondSectionMainValue: [{ secondSectionMainValue: 900 }],
      secondSectionSecondaryValue: [{ secondSectionSecondaryValue: 1000 }],
    },
  },
  [ELEMENT_IDS.AI_RANKINGS_AVG_POSITION]: kpi(2.5, 3),
  [ELEMENT_IDS.AI_RANKINGS_HISTORICAL_TREND]: {
    blocks: {
      lines: [
        {
          legend: 'Acme', period: 'current', x: '2026-10-13T00:00:00Z', y__sov: 0.4,
        },
        {
          legend: 'Acme', period: 'previous', x: '2026-09-13T00:00:00Z', y__sov: 0.3,
        },
      ],
      notes: [],
    },
  },
  [ELEMENT_IDS.AI_RANKINGS_PROMPT_RANKINGS]: {
    blocks: { data: [{ prompt: 'best sofa', model: 'Copilot', mentions: 5 }] },
  },
  [ELEMENT_IDS.AI_RANKINGS_TAGS_OVERVIEW]: {
    blocks: {
      data: [
        { tag: 'origin', responses_with_mentions: 50 },
        { tag: 'origin__human', responses_with_mentions: 30 },
      ],
    },
  },
  [ELEMENT_IDS.AI_RANKINGS_PRODUCT_RANKINGS]: {
    blocks: { data: [{ product: 'Sofa', responses_with_mentions: 12 }] },
  },
  [ELEMENT_IDS.AI_RANKINGS_QUERY_FAN_OUTS]: {
    blocks: {
      data: [
        { prompt_query: 'best sofa', fanouts: 2 },
        { prompt_query: 'best sofa__sofa reviews', fanouts: 7 },
        { prompt_query: 'best chair', fanouts: 5 },
      ],
    },
  },
  [ELEMENT_IDS.SENTIMENT_ANALYSIS_MODEL_FILTER]: {
    blocks: { value: [{ value: 'search-gpt', label: 'ChatGPT' }] },
  },
  [ELEMENT_IDS.SENTIMENT_ANALYSIS_TAGS_FILTER]: {
    blocks: { value: [{ value: 'origin__human' }] },
  },
  [ELEMENT_IDS.SENTIMENT_ANALYSIS_BRAND_FILTER]: {
    blocks: { value: [{ value: 'acme', label: 'Acme' }, { value: 'rival', label: 'Rival Co' }] },
  },
  [ELEMENT_IDS.SENTIMENT_ANALYSIS_PRODUCT_FILTER]: {
    blocks: { value: [{ value: 'sofa', label: 'Sofa' }, { value: 'chair', label: 'Chair' }] },
  },
  [ELEMENT_IDS.SENTIMENT_ANALYSIS_DATES_FILTER]: {
    blocks: {
      value: [{ value: '2026-11-11T00:00:00Z' }, { value: 3 }],
      comparison: [{ value: '2026-10-12' }, { value: '2026-11-11' }],
    },
  },
});
