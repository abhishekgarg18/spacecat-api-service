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

// Diagnostic-only root hooks for pinned esmock 2.8.0. Not loaded by normal tests.
// mockKeys is an internal registration map: each new key represents a fresh
// mocked graph, not a byte allocation or a count of individual retained modules.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const trackerKey = Symbol.for('spacecat.test.esmockMemoryTracker');
const tracker = globalThis[trackerKey] || { registrationsByCallsite: new Map() };
const { registrationsByCallsite } = tracker;
const hookFile = fileURLToPath(import.meta.url);

if (process.env.ESMOCK_MEMORY_PROFILE_DIR && !globalThis[trackerKey]) {
  // Observe esmock's real registration boundary without wrapping its public
  // function (which would change its caller-relative resolution stack).
  // Keep one observer even if a diagnostic loads this fixture under another URL.
  globalThis[trackerKey] = tracker;
  globalThis.mockKeys = new Proxy(globalThis.mockKeys || {}, {
    set(target, property, value) {
      if (!Reflect.has(target, property)) {
        const callsite = new Error().stack.split('\n').find((line) => (
          line.includes(`${path.sep}test${path.sep}`)
          && !line.includes(hookFile)
          && !line.includes(import.meta.url)
          && !line.includes(`${path.sep}node_modules${path.sep}`)
        ))?.trim() || 'unattributed';
        registrationsByCallsite.set(callsite, (registrationsByCallsite.get(callsite) || 0) + 1);
      }
      return Reflect.set(target, property, value);
    },
  });
}

export function parsePssBytes(smapsRollup) {
  const match = smapsRollup.match(/^Pss:\s+(\d+)\s+kB$/m);
  return match ? Number(match[1]) * 1024 : null;
}

function pssSnapshot() {
  if (process.platform !== 'linux') {
    return { pssBytes: null, pssUnavailableReason: 'unsupported-platform' };
  }
  try {
    const pssBytes = parsePssBytes(readFileSync('/proc/self/smaps_rollup', 'utf8'));
    return pssBytes === null
      ? { pssBytes, pssUnavailableReason: 'missing-pss-field' } : { pssBytes };
  } catch {
    return { pssBytes: null, pssUnavailableReason: 'unavailable' };
  }
}

export function graphRegistrations(keys, previous = new Set()) {
  const targets = {};
  for (const [id, value] of Object.entries(keys)) {
    if (!previous.has(id)) {
      const url = String(value).split('?')[0];
      const target = url.startsWith('file:')
        ? path.relative(process.cwd(), fileURLToPath(url)) : url;
      targets[target] = (targets[target] || 0) + 1;
    }
  }
  return targets;
}

let previous;
let started;
let beforeHeap;
let previousCallsites;

export const mochaHooks = {
  beforeAll() {
    if (!process.env.ESMOCK_MEMORY_PROFILE_DIR) {
      throw new Error('ESMOCK_MEMORY_PROFILE_DIR is required for diagnostic hooks');
    }
    previous = new Set(Object.keys(globalThis.mockKeys || {}));
    previousCallsites = new Map(registrationsByCallsite);
    started = performance.now();
    globalThis.gc?.();
    beforeHeap = process.memoryUsage().heapUsed;
  },
  afterAll() {
    globalThis.gc?.();
    const memory = process.memoryUsage();
    const targets = graphRegistrations(globalThis.mockKeys || {}, previous);
    const root = this.test.parent;
    const files = [...new Set([
      ...root.suites.map((suite) => suite.file),
      ...root.tests.map((test) => test.file),
    ].filter(Boolean))].map((file) => path.relative(process.cwd(), file));
    const directory = process.env.ESMOCK_MEMORY_PROFILE_DIR;
    mkdirSync(directory, { recursive: true });
    appendFileSync(path.join(directory, `worker-${process.pid}.jsonl`), `${JSON.stringify({
      pid: process.pid,
      files,
      targets,
      callsites: Object.fromEntries([...registrationsByCallsite].map(([site, count]) => (
        [site.replace(process.cwd(), '.'), count - (previousCallsites.get(site) || 0)]
      )).filter(([, count]) => count > 0)),
      newGraphs: Object.values(targets).reduce((sum, count) => sum + count, 0),
      totalGraphs: Object.keys(globalThis.mockKeys || {}).length,
      heapBefore: beforeHeap,
      heapAfter: memory.heapUsed,
      heapDelta: memory.heapUsed - beforeHeap,
      rss: memory.rss,
      ...pssSnapshot(),
      forcedGc: typeof globalThis.gc === 'function',
      elapsedMs: Math.round(performance.now() - started),
    })}\n`);
  },
};
