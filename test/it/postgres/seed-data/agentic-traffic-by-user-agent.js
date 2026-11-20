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

import { SITE_1_ID, SITE_3_ID } from '../../shared/seed-ids.js';

// Two agents share an aggregation group: filtering must happen before summing/counting.
const rows = [
  {
    site_id: SITE_1_ID, platform: 'DuckDuckGo', user_agent: 'DuckAssistBot', hits: 41,
  },
  {
    site_id: SITE_1_ID, platform: 'ChatGPT', user_agent: 'ChatGPT-User', hits: 59,
  },
  {
    site_id: SITE_3_ID, platform: 'DuckDuckGo', user_agent: 'DuckAssistBot', hits: 700,
  },
].map((row) => ({
  host: 'site1.example.com',
  agent_type: 'Chatbots',
  http_status: 200,
  url_path: '/article',
  page_type: 'article',
  ...row,
}));

export const agenticTrafficDaily = rows.map((row) => ({
  ...row,
  traffic_date: '2026-11-03',
}));

export const agenticTrafficWeekly = rows.map((row) => ({
  ...row,
  week_start: '2026-11-02',
}));
