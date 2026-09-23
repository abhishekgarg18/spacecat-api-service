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
// Request-wide, including each project's first page. The explicit API accepts at most eight
// projects, so 16 preserves the prior envelope of eight first pages plus eight follow-ups while
// also bounding implicit all-market requests.
export const STATS_PER_URL_MAX_TOTAL_PAGES = 16;
// A live 50k-row page is ~18 MiB. Keep headroom for longer URLs while preventing one malformed
// page from consuming an unbounded fraction of the 4 GiB Lambda heap.
export const STATS_PER_URL_MAX_PAGE_BYTES = 32 * 1024 * 1024;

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

function reservePages(budget, count) {
  const pageBudget = budget;
  // Keep the check and decrement synchronous: concurrent pagination walks share this object.
  if (!Number.isSafeInteger(count) || count < 0 || count > pageBudget.value) {
    throw new ElementsTransportError(502, 'Stats-per-URL result exceeds safe pagination budget');
  }
  pageBudget.value -= count;
}

function writePage(rows, pageRows, offset) {
  const target = rows;
  pageRows.forEach((row, index) => {
    target[offset + index] = row;
  });
}

export async function fetchAllStatsPerUrlPages(
  transport,
  workspaceId,
  payload,
  schedule,
  pageBudget,
  pageSize = STATS_PER_URL_PAGE_SIZE,
) {
  reservePages(pageBudget, 1);
  const firstRaw = await schedule(() => transport.fetchElement(
    workspaceId,
    ELEMENT_IDS.STATS_PER_URL,
    buildPagePayload(payload, 0, pageSize),
    { maxResponseBytes: STATS_PER_URL_MAX_PAGE_BYTES },
  ));
  const first = parsePage(firstRaw, 0, pageSize);
  const remainingPageCount = Math.ceil(Math.max(0, first.rowCount - pageSize) / pageSize);
  reservePages(pageBudget, remainingPageCount);
  const offsets = Array.from(
    { length: remainingPageCount },
    (_, index) => (index + 1) * pageSize,
  );
  const rows = new Array(first.rowCount);
  writePage(rows, first.rows, 0);

  await Promise.all(offsets.map((offset) => schedule(async () => {
    const raw = await transport.fetchElement(
      workspaceId,
      ELEMENT_IDS.STATS_PER_URL,
      buildPagePayload(payload, offset, pageSize),
      { maxResponseBytes: STATS_PER_URL_MAX_PAGE_BYTES },
    );
    writePage(rows, parsePage(raw, offset, pageSize, first.rowCount).rows, offset);
  })));

  const sources = new Set();
  for (let index = 0; index < rows.length; index += 1) {
    const source = rows[index]?.source;
    if (source === undefined || source === null) {
      throw new ElementsTransportError(502, 'Stats-per-URL pages are incomplete');
    }
    if (sources.has(source)) {
      throw new ElementsTransportError(502, 'Stats-per-URL returned duplicate sources');
    }
    sources.add(source);
  }

  return {
    ...firstRaw,
    blocks: {
      ...firstRaw.blocks,
      data: rows,
    },
  };
}
