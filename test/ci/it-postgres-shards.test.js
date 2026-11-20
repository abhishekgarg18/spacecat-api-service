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

import { spawn } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { expect } from 'chai';
import {
  MAX_SHARDS, PORT_DEFAULTS, main, mergeTimings, parseArgs, partition, readWeights, shardEnv,
} from '../it/postgres/shards.mjs';
import { createFileTimer, relativeSpec } from '../it/postgres/file-timings.js';

const IT_ROOT = new URL('../it/', import.meta.url);
const LAUNCHER = new URL('../it/postgres/shards.mjs', import.meta.url).pathname;
const COMMAND = ['--', 'npx', 'mocha', '--require', 'test/it/postgres/harness.js'];

// Every source of the IT suite that can name a host port: harness, server, tests, Compose.
// The launcher itself is left out, so a stale PORT_DEFAULTS entry fails the guard below.
function itSources(directory = IT_ROOT.pathname) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return entry.name === 'qualified-binding' ? [] : itSources(file);
    }
    return /\.(m?js|ya?ml)$/.test(entry.name) && file !== LAUNCHER
      ? [readFileSync(file, 'utf8')] : [];
  });
}

const collect = () => {
  const stream = new PassThrough();
  stream.text = '';
  stream.on('data', (chunk) => {
    stream.text += chunk;
  });
  return stream;
};

describe('PostgreSQL IT shard launcher', () => {
  let work;

  beforeEach(() => {
    work = mkdtempSync(path.join(tmpdir(), 'it-shards-test-'));
  });

  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  describe('parseArgs', () => {
    it('reads the shard count, spec and the command after --', () => {
      const options = parseArgs(['--shards', '3', '--spec', 'a/**/*.test.js', ...COMMAND]);
      expect(options).to.include({ shards: 3, spec: 'a/**/*.test.js', select: null });
      expect(options.command).to.deep.equal(COMMAND.slice(1));
    });

    it('accepts --select, --weights and --write-weights', () => {
      expect(parseArgs(['--shards', '2', '--select', '2', '--spec', 'x', '--weights', 'w.json',
        ...COMMAND])).to.include({ select: 2, weights: 'w.json' });
      expect(parseArgs(['--shards', '2', '--spec', 'x', '--write-weights', 'out.json', ...COMMAND]))
        .to.include({ writeWeights: 'out.json' });
    });

    it('rejects a missing command, unknown options, missing values and bad counts', () => {
      expect(() => parseArgs(['--shards', '2', '--spec', 'x'])).to.throw('usage');
      expect(() => parseArgs(['--shards', '2', '--spec', 'x', '--'])).to.throw('usage');
      expect(() => parseArgs(['--jobs', '2', ...COMMAND])).to.throw('unknown option --jobs');
      expect(() => parseArgs(['--spec', 'x', '--shards', ...COMMAND])).to.throw('missing value');
      expect(() => parseArgs(['--shards', '0', '--spec', 'x', ...COMMAND])).to.throw('--shards');
      expect(() => parseArgs(['--shards', String(MAX_SHARDS + 1), '--spec', 'x', ...COMMAND]))
        .to.throw('--shards');
      expect(() => parseArgs(['--shards', '1.5', '--spec', 'x', ...COMMAND])).to.throw('--shards');
      expect(() => parseArgs(['--shards', '2', '--select', '3', '--spec', 'x', ...COMMAND]))
        .to.throw('--select');
      expect(() => parseArgs(['--shards', '2', ...COMMAND])).to.throw('--spec is required');
      expect(() => parseArgs(['--shards', '2', '--select', '1', '--spec', 'x', '--write-weights', 'w',
        ...COMMAND])).to.throw('cannot be combined with --select');
    });
  });

  describe('partition', () => {
    it('puts the heaviest files on the least-loaded shard and keeps each shard sorted', () => {
      const weights = {
        a: 10, b: 9, c: 6, d: 5, e: 4, f: 1,
      };
      const plan = partition(['f', 'e', 'd', 'c', 'b', 'a'], 2, weights);
      expect(plan.map((shard) => shard.weight)).to.deep.equal([19, 16]);
      expect(plan.map((shard) => shard.files)).to.deep.equal([['a', 'd', 'e'], ['b', 'c', 'f']]);
    });

    it('treats files without a weight as the median known weight', () => {
      const plan = partition(['a', 'b', 'c', 'new'], 2, { a: 10, b: 4, c: 2 });
      expect(plan.map((shard) => shard.weight)).to.deep.equal([10, 10]);
      expect(plan[1].files).to.deep.equal(['b', 'c', 'new']);
    });

    it('spreads files evenly by count without weights, and assigns every file exactly once', () => {
      const files = Array.from({ length: 11 }, (_, index) => `f${String(index).padStart(2, '0')}`);
      const plan = partition(files, 3);
      expect(plan.map((shard) => shard.files.length)).to.deep.equal([4, 4, 3]);
      expect(plan.flatMap((shard) => shard.files).sort()).to.deep.equal(files);
    });

    it('is deterministic for equal weights', () => {
      const files = ['c', 'a', 'b', 'd'];
      expect(partition(files, 2, {})).to.deep.equal(partition([...files].reverse(), 2, {}));
    });
  });

  describe('readWeights', () => {
    it('prefers wall_ms, falls back to duration_ms and ignores invalid entries', () => {
      const file = path.join(work, 'weights.json');
      writeFileSync(file, JSON.stringify({
        files: {
          a: { wall_ms: 5, duration_ms: 1 }, b: { duration_ms: 3 }, c: { wall_ms: -1 }, d: {},
        },
      }));
      expect(readWeights(file)).to.deep.equal({ a: 5, b: 3 });
    });

    it('returns no weights for a missing file, and warns about an unreadable one', () => {
      const file = path.join(work, 'broken.json');
      writeFileSync(file, '{');
      const warnings = [];
      expect(readWeights(file, (message) => warnings.push(message))).to.deep.equal({});
      expect(warnings).to.have.lengthOf(1);
      expect(warnings[0]).to.include('unreadable shard weights');
      expect(readWeights(path.join(work, 'missing.json'), (message) => warnings.push(message)))
        .to.deep.equal({});
      expect(readWeights(null)).to.deep.equal({});
      expect(warnings).to.have.lengthOf(1);
    });

    // Stale or missing entries only cost balance (the launcher says so in its output), so the
    // shipped file is checked for shape, not for matching today's spec list exactly.
    it('ships readable weights for integration spec files', () => {
      const warnings = [];
      const weights = readWeights(
        new URL('../it/postgres/shard-weights.json', import.meta.url).pathname,
        (message) => warnings.push(message),
      );
      expect(warnings).to.deep.equal([]);
      expect(Object.keys(weights)).to.not.be.empty;
      Object.keys(weights).forEach((file) => expect(file).to.match(/^test\/it\/postgres\/.+\.test\.js$/));
    });
  });

  describe('shardEnv', () => {
    it('gives every shard its own Compose project and port set, never the default one', () => {
      const used = new Set(Object.values(PORT_DEFAULTS).map(String));
      for (let index = 1; index <= MAX_SHARDS; index += 1) {
        const env = shardEnv(index, MAX_SHARDS, { IT_CONTAINER_PREFIX: 'ci', OTHER: 'kept' });
        expect(env).to.include({
          IT_SHARD_INDEX: String(index),
          IT_SHARD_TOTAL: String(MAX_SHARDS),
          IT_CONTAINER_PREFIX: `ci-s${index}`,
          COMPOSE_PROJECT_NAME: `ci-s${index}`,
          OTHER: 'kept',
        });
        expect(env.IT_CONTAINER_PREFIX).to.match(/^[a-z0-9][a-z0-9_-]*$/);
        Object.keys(PORT_DEFAULTS).forEach((name) => {
          const port = Number(env[name]);
          expect(port, name).to.be.within(1024, 65535);
          expect(used.has(env[name]), `${name}=${port} collides`).to.equal(false);
          used.add(env[name]);
        });
      }
      expect(shardEnv(1, 2, {}).COMPOSE_PROJECT_NAME).to.equal('spacecat-it-s1');
    });

    it('covers every IT port variable the harness, server, tests and Compose file read', () => {
      const names = new Set(itSources().flatMap((source) => [
        ...source.matchAll(/\b(IT_[A-Z0-9_]*PORT)\b/g)].map((match) => match[1])));
      expect([...names].sort()).to.deep.equal(Object.keys(PORT_DEFAULTS).sort());
    });
  });

  describe('mergeTimings', () => {
    it('unions per-shard files and skips shards that wrote nothing', () => {
      const one = path.join(work, 'one.json');
      const two = path.join(work, 'two.json');
      writeFileSync(one, JSON.stringify({ files: { b: { wall_ms: 2 } } }));
      writeFileSync(two, JSON.stringify({ files: { a: { wall_ms: 1 } } }));
      const warnings = [];
      expect(mergeTimings([one, two, path.join(work, 'missing.json')], (m) => warnings.push(m)))
        .to.deep.equal({
          schema_version: 1,
          framework: 'mocha',
          files: { a: { wall_ms: 1 }, b: { wall_ms: 2 } },
        });
      expect(warnings).to.deep.equal([]);
    });

    it('warns about, but does not fail on, a timing file it cannot parse', () => {
      const broken = path.join(work, 'broken.json');
      writeFileSync(broken, 'not json');
      const warnings = [];
      expect(mergeTimings([broken], (m) => warnings.push(m)).files).to.deep.equal({});
      expect(warnings).to.have.lengthOf(1);
      expect(warnings[0]).to.include('unreadable timings');
    });
  });

  describe('main', () => {
    let output;
    let out;

    beforeEach(() => {
      output = '';
      out = new PassThrough();
      out.on('data', (chunk) => {
        output += chunk;
      });
      ['a', 'b', 'c'].forEach((name) => writeFileSync(path.join(work, `${name}.test.js`), ''));
    });

    // The fake test command records its shard environment and files; FAIL_SHARD exits 3.
    const script = [
      'const fs = require("node:fs");',
      'const files = process.argv.slice(1).map((f) => require("node:path").basename(f));',
      'fs.writeFileSync(process.env.OUT_DIR + "/shard-" + process.env.IT_SHARD_INDEX + ".json",',
      '  JSON.stringify({ files, project: process.env.COMPOSE_PROJECT_NAME,',
      '    server: process.env.IT_SERVER_PORT, timings: process.env.TEST_METRICS_TIMINGS_FILE }));',
      'if (process.env.TEST_METRICS_TIMINGS_FILE) fs.writeFileSync(process.env.TEST_METRICS_TIMINGS_FILE,',
      '  JSON.stringify({ files: Object.fromEntries(files.map((f) => [f, { duration_ms: 1 }])) }));',
      'if (process.env.IT_FILE_TIMINGS_FILE) fs.writeFileSync(process.env.IT_FILE_TIMINGS_FILE,',
      '  JSON.stringify({ files: Object.fromEntries(files.map((f) => [f, { wall_ms: 7 }])) }));',
      'if (!process.env.QUIET) console.log("output of shard " + process.env.IT_SHARD_INDEX);',
      'process.exit(process.env.IT_SHARD_INDEX === process.env.FAIL_SHARD ? 3 : 0);',
    ].join('\n');
    let err;
    beforeEach(() => {
      err = collect();
    });
    const run = (args, env = {}, command = [process.execPath, '-e', script]) => main(
      [...(args.includes('--weights') ? [] : ['--weights', path.join(work, 'none.json')]), ...args,
        '--spec', path.join(work, '*.test.js'), '--', ...command],
      {
        ...process.env, OUT_DIR: work, GITHUB_ACTIONS: 'false', GITHUB_STEP_SUMMARY: '', ...env,
      },
      out,
      err,
    );
    const recorded = (index) => JSON.parse(readFileSync(path.join(work, `shard-${index}.json`), 'utf8'));

    it('runs every shard on its own stack and passes when all shards pass', async () => {
      const weights = path.join(work, 'weights.json');
      expect(await run(['--shards', '2', '--weights', weights, '--write-weights', weights])).to.equal(0);
      expect(recorded(1)).to.include({ project: 'spacecat-it-s1', server: '3102' });
      expect(recorded(2)).to.include({ project: 'spacecat-it-s2', server: '3202' });
      expect([...recorded(1).files, ...recorded(2).files].sort())
        .to.deep.equal(['a.test.js', 'b.test.js', 'c.test.js']);
      expect(output).to.include('output of shard 1').and.include('output of shard 2')
        .and.include('| 1 |').and.include('passed');
      expect(Object.keys(JSON.parse(readFileSync(weights, 'utf8')).files)).to.have.lengthOf(3);
    });

    it('fails when any shard fails and still prints every shard', async () => {
      expect(await run(['--shards', '3'], { FAIL_SHARD: '2' })).to.equal(1);
      expect(output).to.include('failed, exit 3').and.include('output of shard 1')
        .and.include('output of shard 3');
    });

    it('writes and merges test-metrics timings per shard', async () => {
      const target = path.join(work, 'timings.json');
      expect(await run(['--shards', '2'], { TEST_METRICS_TIMINGS_FILE: target })).to.equal(0);
      expect(recorded(1).timings).to.not.equal(target);
      expect(Object.keys(JSON.parse(readFileSync(target, 'utf8')).files)).to.have.lengthOf(3);
    });

    it('prints grouped output and the step summary on GitHub Actions', async () => {
      const summary = path.join(work, 'summary.md');
      writeFileSync(summary, '');
      expect(await run(['--shards', '2'], { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary }))
        .to.equal(0);
      expect(output).to.include('::group::IT shard 1/2 (passed').and.include('Per-file wall times');
      expect(readFileSync(summary, 'utf8')).to.include('PostgreSQL integration shards');
    });

    it('runs only the selected shard with --select', async () => {
      expect(await run(['--shards', '3', '--select', '2'], { QUIET: '1' })).to.equal(0);
      expect(recorded(2).project).to.equal('spacecat-it-s2');
      expect(() => recorded(1)).to.throw();
    });

    it('refuses more shards than spec files, so no shard runs without spec files', async () => {
      await run(['--shards', '4']).then(
        () => expect.fail('expected rejection'),
        (error) => expect(error.message).to.include('--shards 4 is more than the 3 spec files'),
      );
      expect(existsSync(path.join(work, 'shard-1.json'))).to.equal(false);
    });

    it('reports a command that cannot start as exit 127', async () => {
      expect(await run(['--shards', '2'], {}, [path.join(work, 'no-such-command')])).to.equal(1);
      expect(output).to.include('failed, exit 127');
      expect(await run(['--shards', '2', '--select', '1'], {}, [path.join(work, 'no-such-command')]))
        .to.equal(127);
    });

    it('notes spec files that have no weight', async () => {
      const weights = path.join(work, 'weights.json');
      writeFileSync(weights, JSON.stringify({ files: { [path.join(work, 'a.test.js')]: { wall_ms: 5 } } }));
      expect(await run(['--shards', '2', '--weights', weights])).to.equal(0);
      expect(output).to.include('2 spec file(s) have no weight');
      expect(err.text).to.equal('');
    });

    it('warns when a passing shard wrote no per-file wall times', async () => {
      expect(await run(['--shards', '1'], {}, [process.execPath, '-e', ''])).to.equal(0);
      expect(err.text).to.include('shard 1 passed but wrote no per-file wall times');
    });

    it('rejects a spec that matches nothing', async () => {
      await main(['--shards', '2', '--spec', path.join(work, 'none-*.js'), '--', 'true'], {}, out)
        .then(() => expect.fail('expected rejection'), (error) => expect(error.message).to.include('no spec files'));
    });
  });
});

describe('PostgreSQL IT shard launcher interrupts', function interrupts() {
  this.timeout(30000);
  let work;
  let dockerLog;
  let launched;

  // A fake shard that starts a grandchild in its own process group, records the grandchild's
  // pid and then waits forever, like a hanging Mocha run.
  const shardScript = [
    'const { spawn } = require("node:child_process");',
    'const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });',
    'require("node:fs").writeFileSync(process.env.OUT_DIR + "/pid-" + process.env.IT_SHARD_INDEX,',
    '  String(sleeper.pid));',
    'console.log("shard " + process.env.IT_SHARD_INDEX + " is running");',
    'setInterval(() => {}, 1000);',
  ].join('\n');
  const pause = (ms) => new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
  const waitFor = async (predicate, what) => {
    const end = Date.now() + 15000;
    while (!predicate()) {
      if (Date.now() > end) {
        throw new Error(`timed out waiting for ${what}`);
      }
      // eslint-disable-next-line no-await-in-loop
      await pause(50);
    }
  };
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const pidOf = (index) => Number(readFileSync(path.join(work, `pid-${index}`), 'utf8'));

  beforeEach(() => {
    work = mkdtempSync(path.join(tmpdir(), 'it-shards-signal-'));
    const bin = path.join(work, 'bin');
    mkdirSync(bin);
    dockerLog = path.join(work, 'docker.log');
    // A docker shim first on PATH records what the launcher asks Compose to do.
    writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\necho "$@" >> "$DOCKER_SHIM_LOG"\n');
    chmodSync(path.join(bin, 'docker'), 0o755);
    ['a', 'b', 'c'].forEach((name) => writeFileSync(path.join(work, `${name}.test.js`), ''));
    launched = (args) => {
      const child = spawn(process.execPath, [LAUNCHER, ...args, '--weights', path.join(work, 'none.json'),
        '--spec', path.join(work, '*.test.js'), '--', process.execPath, '-e', shardScript], {
        env: {
          ...process.env,
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          DOCKER_SHIM_LOG: dockerLog,
          OUT_DIR: work,
          IT_CONTAINER_PREFIX: 'ci',
          GITHUB_ACTIONS: 'false',
          GITHUB_STEP_SUMMARY: '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const result = { stdout: '' };
      child.stdout.on('data', (chunk) => {
        result.stdout += chunk;
      });
      result.exited = new Promise((resolve) => {
        child.once('close', (code) => resolve(code));
      });
      result.child = child;
      return result;
    };
  });

  afterEach(() => {
    readdirSync(work).filter((name) => name.startsWith('pid-')).forEach((name) => {
      try {
        process.kill(Number(readFileSync(path.join(work, name), 'utf8')), 'SIGKILL');
      } catch {
        // already gone
      }
    });
    rmSync(work, { recursive: true, force: true });
  });

  it('forwards SIGTERM to every shard group, prints the log tails and removes every stack', async () => {
    const run = launched(['--shards', '2']);
    await waitFor(
      () => existsSync(path.join(work, 'pid-1')) && existsSync(path.join(work, 'pid-2')),
      'both shards',
    );
    const grandchildren = [pidOf(1), pidOf(2)];
    run.child.kill('SIGTERM');
    expect(await run.exited).to.equal(1);
    await waitFor(() => grandchildren.every((pid) => !alive(pid)), 'the grandchildren to exit');
    expect(run.stdout).to.include('IT shard 1: interrupted by SIGTERM, last 40 lines')
      .and.include('shard 2 is running');
    expect(readFileSync(dockerLog, 'utf8').trim().split('\n').sort()).to.deep.equal([
      'compose -p ci-s1 down -v --remove-orphans',
      'compose -p ci-s2 down -v --remove-orphans',
    ]);
  });

  it('cleans up a --select run on SIGINT as well', async () => {
    const run = launched(['--shards', '3', '--select', '2']);
    await waitFor(() => existsSync(path.join(work, 'pid-2')), 'the selected shard');
    const grandchild = pidOf(2);
    run.child.kill('SIGINT');
    expect(await run.exited).to.equal(1);
    await waitFor(() => !alive(grandchild), 'the grandchild to exit');
    expect(readFileSync(dockerLog, 'utf8').trim()).to.equal('compose -p ci-s2 down -v --remove-orphans');
  });
});

describe('PostgreSQL IT per-file wall clock', () => {
  it('charges each test and the hooks before it to the test file', () => {
    let clock = 0;
    const timer = createFileTimer(() => clock);
    timer.testStarted('ignored-before-begin');
    clock = 10;
    timer.begin();
    clock = 15; // before hooks of a.test.js
    timer.testStarted('a');
    clock = 20;
    timer.testEnded('a');
    clock = 30; // after hooks of a and before hooks of b
    timer.testStarted('b');
    clock = 31.4;
    timer.testEnded('b');
    clock = 33.4; // after hooks of the last describe
    timer.finish();
    clock = 50; // harness teardown is no file's time
    timer.finish();
    expect(timer.result()).to.deep.equal({
      schema_version: 1,
      framework: 'mocha',
      files: {
        a: { wall_ms: 10, tests: 1 },
        b: { wall_ms: 13, tests: 1 },
      },
    });
  });

  it('records spec paths relative to the working directory', () => {
    expect(relativeSpec(path.join(process.cwd(), 'test/it/postgres/a.test.js')))
      .to.equal(path.join('test', 'it', 'postgres', 'a.test.js'));
    expect(relativeSpec(undefined)).to.equal('unknown');
  });
});
