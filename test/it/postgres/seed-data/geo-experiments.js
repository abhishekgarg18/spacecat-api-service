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
  GEO_EXP_1_ID, GEO_EXP_3_ID, SITE_1_ID, SITE_3_ID, OPPTY_1_ID, OPPTY_3_ID,
} from '../../shared/seed-ids.js';

export const geoExperiments = [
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
