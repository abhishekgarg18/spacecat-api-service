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

import { execFileSync } from 'child_process';
import { expect } from 'chai';
import { ctx } from './harness.js';
import { POSTGRES_CONTAINER } from './setup.js';
import { resetPostgres } from './seed.js';
import seoIntegrationTests from '../shared/tests/serenity-seo.js';

describe('SEO and Inspector report workspace contract', () => {
  const sql = (statement) => execFileSync('docker', [
    'exec', POSTGRES_CONTAINER, 'psql', '-U', 'postgres', '-d', 'mysticat',
    '-v', 'ON_ERROR_STOP=1', '-tA', '-c', statement,
  ], { encoding: 'utf8' }).trim();
  const readSchema = () => JSON.parse(sql(
    "SELECT json_build_object('workspace_column', EXISTS("
      + "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'"
      + " AND table_name = 'brand_to_semrush_projects' AND column_name = 'semrush_workspace_id'),"
      + "'index_definition', (SELECT indexdef FROM pg_indexes WHERE schemaname = 'public'"
      + " AND indexname = 'uq_brand_to_semrush_slice_live'));",
  ));
  let originalSchema;

  async function waitForWorkspaceColumn(present) {
    const url = `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}/`;
    let columns;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      const schema = await (await fetch(url)).json();
      columns = schema.definitions?.brand_to_semrush_projects?.properties;
      if (columns && Boolean(columns.semrush_workspace_id) === present) {
        return;
      }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
    }
    throw new Error(`CT-ROW workspace column presence did not become ${present}: ${Object.keys(columns ?? {})}`);
  }

  before(async () => {
    originalSchema = readSchema();
    // Test-only CT-ROW contract; producer migrations/backfill remain deployment prerequisites.
    sql('ALTER TABLE brand_to_semrush_projects ADD COLUMN IF NOT EXISTS semrush_workspace_id text;'
      + ' DROP INDEX IF EXISTS uq_brand_to_semrush_slice_live;'
      + " NOTIFY pgrst, 'reload schema';");
    await waitForWorkspaceColumn(true);
  });

  after(async () => {
    if (!originalSchema) {
      return;
    }
    await resetPostgres();
    sql([
      originalSchema.workspace_column ? '' : 'ALTER TABLE brand_to_semrush_projects DROP COLUMN semrush_workspace_id',
      originalSchema.index_definition || '',
      "NOTIFY pgrst, 'reload schema'",
    ].filter(Boolean).join(';'));
    await waitForWorkspaceColumn(originalSchema.workspace_column);
    expect(readSchema()).to.deep.equal(originalSchema);
  });

  seoIntegrationTests(() => ctx.httpClient, resetPostgres);
});
