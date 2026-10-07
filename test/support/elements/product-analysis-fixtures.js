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

const captures = JSON.parse(readFileSync(
  new URL('../../fixtures/product-analysis/inventory-capture.json', import.meta.url),
  'utf8',
));

export function productAnalysisResponses() {
  return new Map(captures.requests.filter(({ ref }) => /^[MDPF]\d+$/.test(ref)).map((entry) => {
    const raw = structuredClone(entry.responseExcerpt);
    if (raw.pivot) {
      raw.config = { data: raw.pivot };
    }
    // Catalog excerpts are not full sources. Use explicitly synthetic complete sources in tests.
    if (entry.ref.startsWith('F')) {
      raw.blocks.value_statistics = [{ rowCount: raw.blocks.value.length }];
    }
    return [entry.elementId, raw];
  }));
}

export const PRODUCT_ANALYSIS_ORG = 'e07a0aae-b794-41f6-9622-a602203c5a3e';
export const PRODUCT_ANALYSIS_BRAND = 'cb84e91a-f7e9-488b-8220-e0d031941cd7';
export const PRODUCT_ANALYSIS_PROJECT = 'cb4f6443-e01f-4075-a586-85511f136e31';
export const PRODUCT_ANALYSIS_WORKSPACE = '3cbb3c36-4985-4650-8b0a-bd87969af6f2';
