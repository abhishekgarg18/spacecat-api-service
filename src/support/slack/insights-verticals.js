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

export const INSIGHTS_PREPARATION = 'insights-report-preparation';
export const INSIGHTS_GENERATION = 'insights-report-generation';

// Labels let people pick a vertical without knowing the stored keys.
export const INSIGHTS_VERTICAL_LABELS = {
  technology_saas: 'Technology / SaaS',
  financial_services: 'Financial Services',
  retail_ecommerce: 'Retail / E-commerce',
  telecom_media: 'Telecom / Media',
  healthcare_pharma: 'Healthcare / Pharma',
  manufacturing_industrial: 'Manufacturing / Industrial',
  travel_hospitality: 'Travel / Hospitality',
};

export const INSIGHTS_VERTICALS = Object.keys(INSIGHTS_VERTICAL_LABELS);

// Choosing this leaves the vertical empty so Mystique classifies the site with the LLM.
export const AUTO_VERTICAL = 'auto';
