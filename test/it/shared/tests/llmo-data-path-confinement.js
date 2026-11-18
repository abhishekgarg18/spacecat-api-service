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
import { SITE_1_ID } from '../seed-ids.js'; // llmo.dataFolder '/test/llmo'

// Mirrors UNSAFE_FILE_PATH_MESSAGE in src/controllers/llmo/llmo-query-handler.js
const UNSAFE_FILE_PATH_MESSAGE = "File path must be relative to the site's data folder: one or more '/'-separated segments, each starting with a letter, digit or '_' and containing only letters, digits, '_', '-' and '.'";

// A literal '..' or '%2e%2e' segment is collapsed by the HTTP client before it reaches the
// API, so the traversal is sent as '..%2F', which the router keeps inside one path segment.
const ESCAPE = '..%2Fother-site%2Fx.json';

/**
 * LLMO read routes reject any path that could leave the site's data folder with 400, before
 * anything is fetched from the upstream source (which is not reachable from the IT stack).
 *
 * @param {() => object} getHttpClient - Getter for the persona HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 */
export default function llmoDataPathConfinementTests(getHttpClient, resetData) {
  describe('LLMO data path confinement', () => {
    before(() => resetData());

    [
      ['GET /llmo/data with an escaping file query param', `/sites/${SITE_1_ID}/llmo/data?file=${ESCAPE}`],
      ['GET /llmo/data with an escaping sheetType', `/sites/${SITE_1_ID}/llmo/data/..%2Fother-site/x.json`],
      ['GET /llmo/data with an escaping dataSource', `/sites/${SITE_1_ID}/llmo/data/${ESCAPE}`],
      ['GET /llmo/sheet-data with an escaping sheetType', `/sites/${SITE_1_ID}/llmo/sheet-data/..%2Fother-site/x`],
    ].forEach(([label, path]) => {
      it(`returns 400 for ${label}`, async () => {
        const res = await getHttpClient().admin.get(path);
        expect(res.status).to.equal(400);
        expect(res.body.message).to.equal(UNSAFE_FILE_PATH_MESSAGE);
      });
    });
  });
}
