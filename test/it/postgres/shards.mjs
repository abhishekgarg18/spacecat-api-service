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

/**
 * Runs the PostgreSQL integration suite as N isolated shards on one machine.
 *
 *   node test/it/postgres/shards.mjs --shards 3 --spec 'test/it/postgres/**\/*.test.js' \
 *     -- npx mocha --require test/it/postgres/harness.js --timeout 30000
 *
 * Every shard runs the unchanged command plus its share of the spec files, with its own
 * Compose project (IT_CONTAINER_PREFIX = COMPOSE_PROJECT_NAME) and its own host ports, so
 * each shard owns a whole stack (database, PostgREST, S3, vendor mocks, dev server) and the
 * suite's "a test file owns the database" assumption still holds inside a shard.
 * Files are balanced by the per-file times in shard-weights.json (longest first onto the
 * least-loaded shard) and keep their alphabetical order inside a shard.
 *
 * `--select <i>` runs only shard i with inherited output, to reproduce one shard.
 * On SIGINT/SIGTERM the launcher prints the end of each running shard's log, forwards the
 * signal to every shard's process group and removes the shards' Compose projects.
 * With TEST_METRICS_TIMINGS_FILE set (mysticat-ci test-metrics timings), each shard writes
 * its own file and the launcher merges them into the requested one.
 */

import { spawn } from 'node:child_process';
import {
  appendFileSync, closeSync, createReadStream, existsSync, globSync, mkdtempSync, openSync,
  readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

export const MAX_SHARDS = 8;
export const PORT_STRIDE = 100;
export const DEFAULT_WEIGHTS_FILE = fileURLToPath(new URL('./shard-weights.json', import.meta.url));

// Every host port the harness, the dev server or a test binds, with the default used when
// unset. Shard i (1-based) gets default + i * PORT_STRIDE, so no shard uses the default stack.
export const PORT_DEFAULTS = Object.freeze({
  IT_POSTGRES_PORT: 55432,
  IT_POSTGREST_PORT: 3300,
  IT_POSTGREST_ADMIN_PORT: 3301,
  IT_MINIO_PORT: 9100,
  IT_PE_MOCK_PORT: 8443,
  IT_UM_MOCK_PORT: 8444,
  IT_BRAND24_MOCK_PORT: 8445,
  IT_SEMRUSH_RBAC_PORT: 8446,
  IT_SERVER_PORT: 3002,
});

const USAGE = 'usage: shards.mjs --shards <n> --spec <glob> [--select <i>] [--weights <file>] '
  + '[--write-weights <file>] -- <command...>';
const OPTIONS = {
  '--shards': (options, value) => ({ ...options, shards: Number(value) }),
  '--select': (options, value) => ({ ...options, select: Number(value) }),
  '--spec': (options, value) => ({ ...options, spec: value }),
  '--weights': (options, value) => ({ ...options, weights: value }),
  '--write-weights': (options, value) => ({ ...options, writeWeights: value }),
};

export function parseArgs(argv) {
  const separator = argv.indexOf('--');
  if (separator < 0 || separator === argv.length - 1) {
    throw new Error(USAGE);
  }
  let options = {
    shards: null,
    spec: null,
    select: null,
    weights: DEFAULT_WEIGHTS_FILE,
    writeWeights: null,
  };
  const own = argv.slice(0, separator);
  for (let index = 0; index < own.length; index += 2) {
    const [name, value] = [own[index], own[index + 1]];
    if (!OPTIONS[name]) {
      throw new Error(`unknown option ${name}; ${USAGE}`);
    }
    if (value === undefined) {
      throw new Error(`missing value for ${name}`);
    }
    options = OPTIONS[name](options, value);
  }
  if (!Number.isInteger(options.shards) || options.shards < 1 || options.shards > MAX_SHARDS) {
    throw new Error(`--shards must be an integer between 1 and ${MAX_SHARDS}`);
  }
  if (options.select !== null && (!Number.isInteger(options.select)
    || options.select < 1 || options.select > options.shards)) {
    throw new Error('--select must be an integer between 1 and --shards');
  }
  if (!options.spec) {
    throw new Error('--spec is required');
  }
  if (options.select !== null && options.writeWeights) {
    throw new Error('--write-weights needs every shard; it cannot be combined with --select');
  }
  return { ...options, command: argv.slice(separator + 1) };
}

/**
 * Reads per-file weights in milliseconds from the mysticat-ci timings schema
 * (`{ files: { <path>: { duration_ms } } }`), preferring a wall-clock `wall_ms` when present.
 * A missing file means equal weights; an unreadable one too, with a warning.
 */
export function readWeights(file, warn = () => {}) {
  if (!file || !existsSync(file)) {
    return {};
  }
  try {
    const { files } = JSON.parse(readFileSync(file, 'utf8'));
    const weights = {};
    for (const [name, entry] of Object.entries(files || {})) {
      const value = Number(entry?.wall_ms ?? entry?.duration_ms);
      if (Number.isFinite(value) && value >= 0) {
        weights[name] = value;
      }
    }
    return weights;
  } catch (error) {
    warn(`ignoring unreadable shard weights ${file} (${error.message}); balancing by file count`);
    return {};
  }
}

/**
 * Longest-processing-time-first partition: heaviest file onto the least-loaded shard.
 * Files without a weight count as the median known weight (1 when nothing is known).
 * Deterministic for the same inputs; each shard keeps its files in alphabetical order.
 */
export function partition(files, shards, weights = {}) {
  const known = files.map((file) => weights[file])
    .filter((value) => value !== undefined)
    .sort((a, b) => a - b);
  const fallback = known.length ? known[Math.floor(known.length / 2)] : 1;
  const weightOf = (file) => weights[file] ?? fallback;
  const result = Array.from({ length: shards }, () => ({ files: [], weight: 0 }));
  [...files]
    .sort((a, b) => weightOf(b) - weightOf(a) || a.localeCompare(b))
    .forEach((file) => {
      const target = result.reduce((best, shard) => (shard.weight < best.weight ? shard : best));
      target.files.push(file);
      target.weight += weightOf(file);
    });
  result.forEach((shard) => shard.files.sort((a, b) => a.localeCompare(b)));
  return result;
}

export function shardEnv(index, total, env = process.env) {
  const project = `${env.IT_CONTAINER_PREFIX || 'spacecat-it'}-s${index}`;
  const ports = Object.fromEntries(Object.entries(PORT_DEFAULTS)
    .map(([name, port]) => [name, String(port + index * PORT_STRIDE)]));
  return {
    ...env,
    ...ports,
    IT_SHARD_INDEX: String(index),
    IT_SHARD_TOTAL: String(total),
    IT_CONTAINER_PREFIX: project,
    COMPOSE_PROJECT_NAME: project,
  };
}

/**
 * Merges per-shard timing files (same schema, disjoint files) into one object. A missing file
 * (a shard that failed before writing) adds nothing; any other read or parse error is reported.
 */
export function mergeTimings(parts, warn = () => {}) {
  const files = {};
  for (const part of parts) {
    try {
      Object.assign(files, JSON.parse(readFileSync(part, 'utf8')).files);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        warn(`ignoring unreadable timings ${part} (${error.message})`);
      }
    }
  }
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
  return { schema_version: 1, framework: 'mocha', files: sorted };
}

export function writeJson(target, value, indent = 0) {
  const temporary = `${target}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, indent)}\n`);
  renameSync(temporary, target);
}

const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;
export const TAIL_LINES = 40;

function runShard({
  command, files, env, log,
}) {
  const started = Date.now();
  const output = log ? openSync(log, 'w') : null;
  // Own process group, so an interrupt reaches the whole shard (npx, mocha, anything mocha
  // starts) through signalShards, and the launcher decides when to forward it.
  const child = spawn(command[0], [...command.slice(1), ...files], {
    env,
    stdio: output === null ? 'inherit' : ['ignore', output, output],
    detached: process.platform !== 'win32',
  });
  const done = new Promise((resolve) => {
    child.once('error', () => resolve({ code: 127, signal: null }));
    child.once('close', (code, signal) => resolve({ code, signal }));
  }).then((result) => {
    if (output !== null) {
      closeSync(output);
    }
    return { ...result, ms: Date.now() - started };
  });
  return { child, done };
}

async function printLog(file, header, collapse, env, out) {
  const grouped = collapse && env.GITHUB_ACTIONS === 'true';
  out.write(grouped ? `::group::${header}\n` : `\n===== ${header} =====\n`);
  if (existsSync(file)) {
    const stream = createReadStream(file);
    stream.pipe(out, { end: false });
    await finished(stream);
  }
  out.write(grouped ? '::endgroup::\n' : '\n');
}

export function logTail(file, lines = TAIL_LINES) {
  try {
    return readFileSync(file, 'utf8').split('\n').slice(-lines - 1).join('\n');
  } catch {
    return '';
  }
}

function signalShards(shards, signal) {
  for (const { child } of shards) {
    try {
      if (process.platform === 'win32') {
        child.kill(signal);
      } else {
        process.kill(-child.pid, signal);
      }
    } catch {
      // already gone, or never started
    }
  }
}

/** Removes the shards' Compose projects in parallel after an interrupt (best effort). */
function removeProjects(projects, warn) {
  return Promise.all(projects.map((project) => new Promise((resolve) => {
    const child = spawn('docker', ['compose', '-p', project, 'down', '-v', '--remove-orphans'], {
      stdio: 'ignore',
      timeout: 60_000,
    });
    child.once('error', (error) => {
      warn(`could not remove Compose project ${project} (${error.message})`);
      resolve();
    });
    child.once('close', (code, signal) => {
      if (code !== 0) {
        warn(`docker compose -p ${project} down ended with ${code ?? signal}`);
      }
      resolve();
    });
  })));
}

/**
 * Forwards SIGINT/SIGTERM to every shard's process group until stopped. A shard that hangs
 * shows nothing until it ends, so the end of each running shard's log is printed first.
 */
function supervise(shards, out) {
  let interrupted = null;
  const forward = (signal) => {
    if (!interrupted) {
      shards.filter(({ log, finished: ended }) => log && !ended).forEach(({ index, log }) => {
        out.write(`\n===== IT shard ${index}: interrupted by ${signal}, last ${TAIL_LINES} lines =====\n`
          + `${logTail(log)}\n`);
      });
    }
    interrupted = signal;
    signalShards(shards, signal);
  };
  process.on('SIGINT', forward);
  process.on('SIGTERM', forward);
  return {
    interrupted: () => interrupted,
    stop() {
      process.removeListener('SIGINT', forward);
      process.removeListener('SIGTERM', forward);
    },
  };
}

async function runSelected(options, plan, env, out, warn) {
  const shard = plan[options.select - 1];
  const shardEnvironment = shardEnv(options.select, options.shards, env);
  out.write(`IT shard ${options.select}/${options.shards}: ${shard.files.length} files, `
    + `Compose project ${shardEnvironment.COMPOSE_PROJECT_NAME}\n`);
  const running = runShard({ command: options.command, files: shard.files, env: shardEnvironment });
  const supervisor = supervise([{ index: options.select, ...running }], out);
  const { code, signal } = await running.done;
  supervisor.stop();
  if (supervisor.interrupted()) {
    await removeProjects([shardEnvironment.COMPOSE_PROJECT_NAME], warn);
    return 1;
  }
  return signal ? 1 : code;
}

export async function main(
  argv = process.argv.slice(2),
  env = process.env,
  out = process.stdout,
  err = process.stderr,
) {
  const warn = (message) => err.write(`[it-shards] warning: ${message}\n`);
  const options = parseArgs(argv);
  const files = globSync(options.spec).map((file) => path.normalize(file)).sort();
  if (!files.length) {
    throw new Error(`no spec files match ${options.spec}`);
  }
  if (options.shards > files.length) {
    // An empty shard would run the command without spec files, and mocha would then fall back
    // to the whole ./test tree.
    throw new Error(`--shards ${options.shards} is more than the ${files.length} spec files `
      + `matching ${options.spec}; every shard needs at least one file`);
  }
  const weights = readWeights(options.weights, warn);
  const plan = partition(files, options.shards, weights);
  const weighted = files.some((file) => weights[file] !== undefined);
  const unweighted = files.filter((file) => weights[file] === undefined);
  if (weighted && unweighted.length) {
    out.write(`${unweighted.length} spec file(s) have no weight in ${options.weights} and count as `
      + 'the median; refresh it when shard times drift apart\n');
  }
  const estimate = (shard) => (weighted ? seconds(shard.weight) : 'n/a');
  if (options.select !== null) {
    return runSelected(options, plan, env, out, warn);
  }

  const timingsTarget = env.TEST_METRICS_TIMINGS_FILE;
  const work = mkdtempSync(path.join(env.RUNNER_TEMP || tmpdir(), 'it-shards-'));
  try {
    const shards = plan.map((shard, offset) => {
      const index = offset + 1;
      const shardEnvironment = shardEnv(index, options.shards, env);
      const timings = timingsTarget ? path.join(work, `timings-${index}.json`) : null;
      if (timings) {
        shardEnvironment.TEST_METRICS_TIMINGS_FILE = timings;
      }
      const fileTimings = path.join(work, `file-timings-${index}.json`);
      shardEnvironment.IT_FILE_TIMINGS_FILE = fileTimings;
      const log = path.join(work, `shard-${index}.log`);
      const project = shardEnvironment.COMPOSE_PROJECT_NAME;
      out.write(`IT shard ${index}/${options.shards}: ${shard.files.length} files, `
        + `estimated ${estimate(shard)}, Compose project ${project}\n`);
      return {
        ...shard,
        index,
        log,
        timings,
        fileTimings,
        project,
        ...runShard({
          command: options.command,
          files: shard.files,
          env: shardEnvironment,
          log,
        }),
      };
    });
    const supervisor = supervise(shards, out);

    // Print each shard's whole output once it finishes, one at a time and never interleaved.
    // A passing shard is collapsed into a log group; a failing one stays expanded.
    let printing = Promise.resolve();
    const results = await Promise.all(shards.map(async (shard) => {
      const result = await shard.done;
      Object.assign(shard, { finished: true });
      const ok = result.code === 0 && !result.signal;
      const outcome = ok ? 'passed' : `failed, exit ${result.code ?? result.signal}`;
      printing = printing.then(() => printLog(shard.log, `IT shard ${shard.index}/${options.shards} `
        + `(${outcome}, ${seconds(result.ms)}, ${shard.files.length} files)`, ok, env, out));
      await printing;
      return { shard, result, ok };
    }));
    supervisor.stop();
    const interrupted = supervisor.interrupted();

    if (interrupted) {
      await removeProjects(shards.map(({ project }) => project), warn);
    }
    if (timingsTarget) {
      writeJson(timingsTarget, mergeTimings(shards.map(({ timings }) => timings), warn));
    }
    results.filter(({ ok, shard }) => ok && !existsSync(shard.fileTimings))
      .forEach(({ shard }) => warn(`shard ${shard.index} passed but wrote no per-file wall times`));
    const fileTimes = mergeTimings(shards.map(({ fileTimings }) => fileTimings), warn);
    if (options.writeWeights) {
      writeJson(options.writeWeights, fileTimes, 2);
    }
    if (env.GITHUB_ACTIONS === 'true' && Object.keys(fileTimes.files).length) {
      // Copy into test/it/postgres/shard-weights.json to rebalance the shards.
      out.write(`::group::Per-file wall times (shard-weights.json)\n${
        JSON.stringify(fileTimes, null, 2)}\n::endgroup::\n`);
    }
    const rows = results.map(({ shard, result, ok }) => `| ${shard.index} | ${shard.files.length} | `
      + `${estimate(shard)} | ${seconds(result.ms)} | ${ok ? 'passed' : 'failed'} |`);
    const table = '### PostgreSQL integration shards\n\n'
      + '| Shard | Files | Estimated | Wall time | Result |\n| ---: | ---: | ---: | ---: | --- |\n'
      + `${rows.join('\n')}\n`;
    out.write(`\n${table}`);
    if (env.GITHUB_STEP_SUMMARY) {
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${table}\n`);
    }
    return results.every(({ ok }) => ok) && !interrupted ? 0 : 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 2;
    },
  );
}
