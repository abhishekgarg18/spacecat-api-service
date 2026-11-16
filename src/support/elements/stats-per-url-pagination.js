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
// Before pagination, aggregate and trend paths each had an independent concurrency-8 bound,
// so a request could already issue 16 upstream calls. Keep that historical peak under one shared
// limiter while the page/byte budgets below bound the newly retained data.
// With more scopes than slots, a late page 0 can still wait behind an already-started
// speculative page; it holds its slot until it settles or is cancelled.
export const STATS_PER_URL_CONCURRENCY = 16;
// Sixteen follow-up pages, matching the 800k-row ("sixteen full 50k pages") budget below so the
// two ceilings are consistent: a request the row budget would admit is not separately rejected by
// a tighter page pool. The shared pool still bounds total retained pages across concurrent walks;
// the row budget is the real memory bound.
export const STATS_PER_URL_MAX_REMAINING_PAGES = 16;
// Equivalent to sixteen full 50k pages, but expressed as rows so brands with many small markets
// are not rejected merely for having more than sixteen mandatory first pages.
export const STATS_PER_URL_MAX_TOTAL_ROWS = 800_000;
// A live 50k-row page is ~18 MiB. Keep headroom for longer URLs while preventing one malformed
// page from consuming an unbounded fraction of the 4 GiB Lambda heap.
export const STATS_PER_URL_MAX_PAGE_BYTES = 32 * 1024 * 1024;

const STATS_PER_URL_SORT_COLUMNS = Object.freeze(['source asc']);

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

function paginationError(message, {
  workspaceId, projectId, ...details
}) {
  return new ElementsTransportError(
    502,
    message,
    {
      projectId,
      ...details,
    },
    {
      method: 'POST',
      endpoint: `/products/ai/elements/${ELEMENT_IDS.STATS_PER_URL}/data`,
      workspaceId,
      elementId: ELEMENT_IDS.STATS_PER_URL,
    },
  );
}

function parsePage(raw, offset, pageSize, expectedRowCount, requestContext) {
  const rows = raw?.blocks?.data;
  const rowCount = raw?.blocks?.data_statistics?.[0]?.rowCount;
  if (!Array.isArray(rows)
    || !Number.isSafeInteger(rowCount)
    || rowCount < 0
    || (expectedRowCount !== undefined && rowCount !== expectedRowCount)) {
    throw paginationError('Malformed Stats-per-URL pagination metadata', {
      ...requestContext,
      offset,
      actualRows: Array.isArray(rows) ? rows.length : undefined,
      rowCount,
    });
  }

  const expectedRows = Math.min(pageSize, Math.max(0, rowCount - offset));
  if (rows.length !== expectedRows) {
    throw paginationError('Stats-per-URL returned an incomplete page', {
      ...requestContext,
      offset,
      expectedRows,
      actualRows: rows.length,
      rowCount,
    });
  }

  return { rows, rowCount };
}

function reserveBudget(budget, key, count, requestContext) {
  const requestBudget = budget;
  // Keep the check and decrement synchronous: concurrent pagination walks share this object.
  if (!Number.isSafeInteger(count) || count < 0 || count > requestBudget[key]) {
    throw paginationError('Stats-per-URL result exceeds safe pagination budget', {
      ...requestContext,
      budget: key,
      requested: count,
      remaining: requestBudget[key],
    });
  }
  requestBudget[key] -= count;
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
  requestBudget,
  pageSize = STATS_PER_URL_PAGE_SIZE,
) {
  const requestContext = {
    workspaceId,
    projectId: payload.project_id,
  };
  let speculativeStarted = false;
  const fetchPage = (offset, signal) => schedule(() => {
    if (signal) {
      // Aborted while still queued: free the slot without an upstream call.
      signal.throwIfAborted();
      speculativeStarted = true;
    }
    return transport.fetchElement(
      workspaceId,
      ELEMENT_IDS.STATS_PER_URL,
      buildPagePayload(payload, offset, pageSize),
      {
        maxResponseBytes: STATS_PER_URL_MAX_PAGE_BYTES,
        ...(signal && { signal, speculative: true }),
      },
    );
  }, { lowPriority: Boolean(signal) });

  // The second page is requested alongside the first because each page costs a full upstream
  // aggregate (~8-15s live); waiting for rowCount first pushed >50k-source scopes past the
  // ~15s CDN first-byte timeout. It runs only in spare limiter slots, outside the page budget
  // until page 0 proves it is needed (at most one per walk, capped at MAX_PAGE_BYTES).
  // Opt-in per transport (only per-user IMS calls): on the shared Enterprise OAuth principal a
  // speculative 429 would throttle required machine calls, and an abort does not stop Semrush.
  const speculation = transport.supportsSpeculativeRequests === true
    ? new AbortController()
    : undefined;
  const firstRawPending = fetchPage(0);
  const speculativeRaw = speculation && fetchPage(pageSize, speculation.signal);
  speculativeRaw?.catch(() => {});

  let first;
  let firstRaw;
  let remainingPageCount;
  try {
    firstRaw = await firstRawPending;
    first = parsePage(firstRaw, 0, pageSize, undefined, requestContext);
    reserveBudget(requestBudget, 'rows', first.rowCount, requestContext);
    remainingPageCount = Math.ceil(Math.max(0, first.rowCount - pageSize) / pageSize);
    reserveBudget(requestBudget, 'remainingPages', remainingPageCount, requestContext);
  } catch (e) {
    speculation?.abort();
    throw e;
  }

  let secondRaw;
  if (remainingPageCount > 0 && speculativeStarted) {
    secondRaw = speculativeRaw;
  } else {
    // Unneeded, or still queued behind required work: cancel it and, if needed, re-request
    // the page at normal priority so it is not starved by the low-priority lane.
    speculation?.abort();
    if (remainingPageCount > 0) {
      secondRaw = fetchPage(pageSize);
    }
  }

  const rows = new Array(first.rowCount);
  writePage(rows, first.rows, 0);

  const storePage = (raw, offset) => writePage(
    rows,
    parsePage(raw, offset, pageSize, first.rowCount, requestContext).rows,
    offset,
  );
  const offsets = Array.from(
    { length: Math.max(0, remainingPageCount - 1) },
    (_, index) => (index + 2) * pageSize,
  );

  await Promise.all([
    ...(secondRaw ? [secondRaw.then((raw) => storePage(raw, pageSize))] : []),
    ...offsets.map(async (offset) => storePage(await fetchPage(offset), offset)),
  ]);

  const sources = new Set();
  for (let index = 0; index < rows.length; index += 1) {
    const source = rows[index]?.source;
    if (source === undefined || source === null) {
      throw paginationError('Stats-per-URL pages are incomplete', {
        ...requestContext,
        offset: index,
        rowCount: first.rowCount,
      });
    }
    if (sources.has(source)) {
      throw paginationError('Stats-per-URL returned duplicate sources', {
        ...requestContext,
        offset: index,
        rowCount: first.rowCount,
      });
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
