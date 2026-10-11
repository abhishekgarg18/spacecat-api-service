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
import { expect } from 'chai';
import {
  HLX_BRANDPRESENCE_PG_MIGRATION_SITE_IDS,
  HLX_SHEET_DATA_PG_MIGRATION_FORBIDDEN_MESSAGE,
  isHlxSheetDataBlocked,
} from '../../src/support/hlx-pg-migration.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('hlx-pg-migration', () => {
  it('blocks brand-presence for every id of the exported set', () => {
    expect(HLX_BRANDPRESENCE_PG_MIGRATION_SITE_IDS.size).to.be.greaterThan(0);
    HLX_BRANDPRESENCE_PG_MIGRATION_SITE_IDS.forEach((siteId) => {
      expect(isHlxSheetDataBlocked(siteId, 'brand-presence'), siteId).to.equal(true);
    });
  });

  it('blocks nothing but the literal brand-presence sheet type', () => {
    HLX_BRANDPRESENCE_PG_MIGRATION_SITE_IDS.forEach((siteId) => {
      ['agentic-traffic', '', undefined, 'Brand-Presence', 'brand-presence/'].forEach((sheetType) => {
        expect(isHlxSheetDataBlocked(siteId, sheetType), `${siteId} ${sheetType}`).to.equal(false);
      });
    });
  });

  it('does not block a site outside the set or a missing site id', () => {
    expect(isHlxSheetDataBlocked('11111111-1111-4111-8111-111111111111', 'brand-presence'))
      .to.equal(false);
    expect(isHlxSheetDataBlocked(undefined, 'brand-presence')).to.equal(false);
  });

  it('keeps every id a lowercase UUID string, the form the route compares against', () => {
    HLX_BRANDPRESENCE_PG_MIGRATION_SITE_IDS.forEach((siteId) => {
      expect(siteId).to.match(UUID);
    });
  });

  it('keeps the exact message the data routes answer with', () => {
    expect(HLX_SHEET_DATA_PG_MIGRATION_FORBIDDEN_MESSAGE)
      .to.equal('Access to HLX sheet data has been blocked for this site due to PG migration');
  });

  it('keeps a pasted copy of the ids out of the two readers', () => {
    ['../../src/controllers/llmo/llmo.js', '../../src/support/opportunity-view/sources.js'].forEach((path) => {
      const text = readFileSync(new URL(path, import.meta.url), 'utf8');
      HLX_BRANDPRESENCE_PG_MIGRATION_SITE_IDS.forEach((siteId) => {
        expect(text, `${path} ${siteId}`).to.not.contain(siteId);
      });
    });
  });
});
