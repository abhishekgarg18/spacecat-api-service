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

import { renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

/**
 * Wall-clock time per spec file, hooks included, from the harness's root beforeEach/afterEach.
 * Each test's time (with its beforeEach/afterEach hooks) goes to its own file; the gap before a
 * test (the after hooks of the previous describe and the before hooks of this one, such as
 * resetData and seeding) goes to the file of the test that follows it, and the after hooks of
 * the last describe go to the last file (finish). Harness setup and teardown (containers, dev
 * server) belong to no file and are not counted. The shard launcher
 * balances shards with these numbers (see shards.mjs and shard-weights.json).
 */
export function createFileTimer(now = () => performance.now()) {
  const files = {};
  let mark = null;
  let last = null;
  const entry = (file) => {
    files[file] ||= { wall_ms: 0, tests: 0 };
    return files[file];
  };
  return {
    begin() {
      mark = now();
    },
    testStarted(file) {
      const time = now();
      if (mark !== null) {
        entry(file).wall_ms += time - mark;
      }
      mark = time;
    },
    testEnded(file) {
      const time = now();
      const current = entry(file);
      if (mark !== null) {
        current.wall_ms += time - mark;
      }
      current.tests += 1;
      mark = time;
      last = file;
    },
    finish() {
      if (mark !== null && last !== null) {
        entry(last).wall_ms += now() - mark;
      }
      mark = null;
    },
    result() {
      return {
        schema_version: 1,
        framework: 'mocha',
        files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))
          .map(([file, { wall_ms: wall, tests }]) => [file, { wall_ms: Math.round(wall), tests }])),
      };
    },
  };
}

export const relativeSpec = (file) => (file ? path.relative(process.cwd(), file) : 'unknown');

export function writeFileTimings(target, timer) {
  const temporary = `${target}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(timer.result(), null, 2)}\n`);
  renameSync(temporary, target);
}
