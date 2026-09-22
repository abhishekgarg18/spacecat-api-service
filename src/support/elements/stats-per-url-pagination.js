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

import { ELEMENT_IDS } from './element-ids.js';
import { ElementsTransportError } from './errors.js';

export const STATS_PER_URL_PAGE_SIZE = 50_000;
export const STATS_PER_URL_CONCURRENCY = 8;
export const STATS_PER_URL_MAX_REMAINING_PAGES = 8;

const STATS_PER_URL_SORT_COLUMNS = Object.freeze(['source asc']);

export function createConcurrencyLimiter(limit) {
  const maxActive = Math.max(1, limit);
  let active = 0;
  const queue = [];

  return (task) => new Promise((resolve, reject) => {
    const run = async () => {
      active += 1;
      try {
        resolve(await task());
      } catch (e) {
        reject(e);
      } finally {
        active -= 1;
        queue.shift()?.();
      }
    };

    if (active < maxActive) {
      run();
    } else {
      queue.push(run);
    }
  });
}

function buildPagePayload(payload, offset, pageSize) {
  return {
    ...payload,
    statistics: { rowCount: { col: '*', func: 'count' } },
    pagination: {
      limit: pageSize,
      offset,
      sort_columns: [...STATS_PER_URL_SORT_COLUMNS],
    },
  };
}

function parsePage(raw, offset, pageSize, expectedRowCount) {
  const rows = raw?.blocks?.data;
  const rowCount = raw?.blocks?.data_statistics?.[0]?.rowCount;
  if (!Array.isArray(rows)
    || !Number.isSafeInteger(rowCount)
    || rowCount < 0
    || (expectedRowCount !== undefined && rowCount !== expectedRowCount)) {
    throw new ElementsTransportError(502, 'Malformed Stats-per-URL pagination metadata');
  }

  const expectedRows = Math.min(pageSize, Math.max(0, rowCount - offset));
  if (rows.length !== expectedRows) {
    throw new ElementsTransportError(502, 'Stats-per-URL returned an incomplete page');
  }

  return { rows, rowCount };
}

export async function fetchAllStatsPerUrlPages(
  transport,
  workspaceId,
  payload,
  schedule,
  remainingPageBudget,
  pageSize = STATS_PER_URL_PAGE_SIZE,
) {
  const budget = remainingPageBudget;
  const firstRaw = await schedule(() => transport.fetchElement(
    workspaceId,
    ELEMENT_IDS.STATS_PER_URL,
    buildPagePayload(payload, 0, pageSize),
  ));
  const first = parsePage(firstRaw, 0, pageSize);
  const offsets = [];
  for (let offset = pageSize; offset < first.rowCount; offset += pageSize) {
    offsets.push(offset);
  }

  if (offsets.length > budget.value) {
    throw new ElementsTransportError(502, 'Stats-per-URL result exceeds safe pagination budget');
  }
  budget.value -= offsets.length;

  const remainingPages = await Promise.all(offsets.map((offset) => schedule(async () => {
    const raw = await transport.fetchElement(
      workspaceId,
      ELEMENT_IDS.STATS_PER_URL,
      buildPagePayload(payload, offset, pageSize),
    );
    return parsePage(raw, offset, pageSize, first.rowCount).rows;
  })));
  const rows = [first.rows, ...remainingPages].flat();
  const sources = new Set(rows.map((row) => row?.source));
  if (rows.length !== first.rowCount
    || sources.size !== first.rowCount
    || sources.has(undefined)
    || sources.has(null)) {
    throw new ElementsTransportError(502, 'Stats-per-URL pages are incomplete or overlapping');
  }

  return {
    ...firstRaw,
    blocks: {
      ...firstRaw.blocks,
      data: rows,
    },
  };
}
