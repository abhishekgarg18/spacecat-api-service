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

import {
  GEO_EXP_1_ID,
  GEO_EXP_3_ID,
  GEO_EXP_AUTO_EXTEND_IDLE_ID,
  GEO_EXP_AUTO_EXTEND_RUNNING_ID,
  GEO_EXP_AUTO_EXTEND_FINISHED_ID,
  GEO_EXP_AUTO_EXTEND_COMPLETED_ID,
  SITE_1_ID,
  SITE_3_ID,
  OPPTY_1_ID,
  OPPTY_3_ID,
} from '../../shared/seed-ids.js';

const completedGeoExperiments = [
  { id: GEO_EXP_1_ID, site_id: SITE_1_ID, opportunity_id: OPPTY_1_ID },
  { id: GEO_EXP_3_ID, site_id: SITE_3_ID, opportunity_id: OPPTY_3_ID },
].map((experiment) => ({
  ...experiment,
  name: 'Source insights integration fixture',
  type: 'onsite_opportunity_deployment',
  status: 'COMPLETED',
  phase: 'impact_measurement_done',
  prompts_count: 1,
  prompts_location: `geo-experiments/${experiment.site_id}/${experiment.id}-prompts.json`,
  insights_location: `geo-experiments/${experiment.id}/insights/post_analysis/insights.json`,
  insights_list: [
    {
      window: 0,
      type: 'baseline',
      location: `geo-experiments/${experiment.id}/insights/baseline/insights.json`,
    },
    {
      window: 1,
      type: 'post_analysis',
      location: `geo-experiments/${experiment.id}/insights/post_analysis/insights.json`,
    },
  ],
  metadata: { sourceAttribution: true },
}));

const scheduleLeg = { expiryMs: 604800000, platforms: ['chatgpt_free', 'perplexity'] };
const autoExtendMetadata = {
  urls: ['https://site1.example.com/a'],
  scheduleConfig: { pre: scheduleLeg, post: scheduleLeg },
};

// IN_PROGRESS experiments the auto-extend enable/disable tests change; each keeps metadata keys
// besides `extension` so the tests can prove a real save does not drop them.
const autoExtendGeoExperiments = [
  {
    id: GEO_EXP_AUTO_EXTEND_IDLE_ID,
    phase: 'post_analysis_started',
    metadata: autoExtendMetadata,
  },
  {
    id: GEO_EXP_AUTO_EXTEND_RUNNING_ID,
    phase: 'post_extension_analysis_started',
    metadata: {
      ...autoExtendMetadata,
      extension: {
        enabled: true, maxWindows: 4, windowSize: 14, currentWindow: 3,
      },
    },
  },
].map((experiment) => ({
  ...experiment,
  site_id: SITE_1_ID,
  opportunity_id: OPPTY_1_ID,
  name: 'Auto-extend integration fixture',
  type: 'onsite_opportunity_deployment',
  status: 'IN_PROGRESS',
  prompts_count: 0,
  insights_list: [],
}));

// A COMPLETED experiment with measured Extension 1: an admin can request Extension 2.
const finishedAutoExtendGeoExperiment = {
  id: GEO_EXP_AUTO_EXTEND_FINISHED_ID,
  site_id: SITE_1_ID,
  opportunity_id: OPPTY_1_ID,
  name: 'Auto-extend finished integration fixture',
  type: 'onsite_opportunity_deployment',
  status: 'COMPLETED',
  phase: 'post_extension_impact_measurement_done',
  prompts_count: 0,
  insights_list: [{
    window: 1,
    type: 'post_analysis',
    location: `geo-experiments/${GEO_EXP_AUTO_EXTEND_FINISHED_ID}/insights/post_analysis/insights.json`,
  }, {
    window: 2,
    type: 'post_extension_1',
    location: `geo-experiments/${GEO_EXP_AUTO_EXTEND_FINISHED_ID}/insights/post_extension_1/insights.json`,
  }],
  metadata: {
    ...autoExtendMetadata,
    extension: {
      enabled: true, maxWindows: 2, windowSize: 14, currentWindow: 2, completionReason: 'max_windows_reached',
    },
  },
};

// A COMPLETED experiment an admin can extend (its own row, so the 202 test changes no shared data).
const extendableCompletedGeoExperiment = {
  ...finishedAutoExtendGeoExperiment,
  id: GEO_EXP_AUTO_EXTEND_COMPLETED_ID,
  name: 'Auto-extend completed integration fixture',
  phase: 'impact_measurement_done',
  insights_list: [{
    window: 1,
    type: 'post_analysis',
    location: `geo-experiments/${GEO_EXP_AUTO_EXTEND_COMPLETED_ID}/insights/post_analysis/insights.json`,
  }],
  metadata: autoExtendMetadata,
};

export const geoExperiments = [
  ...completedGeoExperiments,
  ...autoExtendGeoExperiments,
  finishedAutoExtendGeoExperiment,
  extendableCompletedGeoExperiment,
];
