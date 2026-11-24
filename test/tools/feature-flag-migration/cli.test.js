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
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  mkdtemp, writeFile, appendFile, open, unlink, rmdir,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'mocha';
import {
  runCli, readLedger, createMigrationCommands,
} from '../../../tools/feature-flag-migration/cli.js';
import { exportWave } from '../../../tools/feature-flag-migration/export.js';
import { MigrationError, safeFailure } from '../../../tools/feature-flag-migration/ledger.js';
import {
  exportFixture, id, protectedFixture, reviewedLedger,
} from '../../fixtures/feature-flag-migration/protected-store.js';

describe('9642 closed command reports', () => {
  const reportRef = {
    artifactId: id(81), contentDigest: 'a'.repeat(64), cipherDigest: 'b'.repeat(64),
  };
  const recoveryRef = {
    allocatedartifactId: id(82),
    expectedcontentDigest: 'c'.repeat(64),
    expectedbyteLength: '123',
  };
  const complete = {
    status: 'complete', code: 'COMPLETE', count: '0', reportRef,
  };
  const partial = {
    status: 'partial', code: 'PARTIAL', count: '2', reportRef,
  };
  const unknown = {
    status: 'unknown', code: 'OUTCOME_UNKNOWN', count: '1', reportRef,
  };
  const artifactUnknown = {
    status: 'unknown', code: 'ARTIFACT_UNKNOWN', count: '0', recoveryRef,
  };

  async function invoke(result) {
    const events = [];
    const exit = await runCli(['apply'], {
      commands: [{ name: 'apply', execute: async () => result }],
      output: (v) => events.push(v),
    });
    return { exit, events };
  }

  const valid = [
    complete,
    partial,
    unknown,
    artifactUnknown,
    { ...artifactUnknown, reportRef, count: '9223372036854775807' },
    { status: 'blocked', code: 'UNRESOLVED', count: '0' },
    {
      status: 'blocked', code: 'VALIDATION_FAILED', count: '0', reportRef,
    },
  ];
  valid.forEach((result, n) => {
    it(`projects only the approved report envelope and exact exit (${n})`, async () => {
      const observed = await invoke(result);
      assert.equal(observed.exit, result.status === 'complete' ? 0 : 1);
      assert.deepEqual(observed.events, [{ stage: 'cli', ...result }]);
    });
  });

  const invalid = [
    { ...complete, private: 'SYNTHETIC_PRIVATE_SENTINEL' },
    { ...complete, stage: 'artifact' },
    { ...complete, count: 0 },
    { ...complete, count: '01' },
    { ...complete, count: '9223372036854775808' },
    { ...complete, count: '-1' },
    { ...complete, status: 'success' },
    { ...complete, code: 'PARTIAL' },
    { ...complete, reportRef: undefined },
    { ...complete, reportRef: { ...reportRef, value: 'SYNTHETIC_PRIVATE_SENTINEL' } },
    { ...complete, reportRef: { ...reportRef, artifactId: 'not-an-id' } },
    { ...complete, reportRef: { ...reportRef, contentDigest: 'A'.repeat(64) } },
    { ...complete, recoveryRef },
    { ...partial, count: '0' },
    { ...partial, recoveryRef },
    { ...unknown, reportRef: undefined },
    { ...unknown, recoveryRef },
    { ...artifactUnknown, recoveryRef: undefined },
    { ...artifactUnknown, recoveryRef: { ...recoveryRef, raw: 'SYNTHETIC_PRIVATE_SENTINEL' } },
    { ...artifactUnknown, recoveryRef: { ...recoveryRef, expectedbyteLength: 123 } },
    { ...artifactUnknown, recoveryRef: { ...recoveryRef, expectedbyteLength: '01' } },
    { ...artifactUnknown, code: 'FAILED' },
    { status: 'blocked', code: 'UNRESOLVED', count: '1' },
    { status: 'blocked', code: 'FAILED', count: '0' },
  ];
  invalid.forEach((result, n) => {
    it(`rejects a malformed new report without exposing its contents (${n})`, async () => {
      assert.deepEqual(await invoke(result), {
        exit: 1, events: [{ stage: 'cli', code: 'INVALID_RESPONSE' }],
      });
    });
  });

  it('snapshots and freezes opaque references independently of producer mutation', async () => {
    const supplied = {
      ...artifactUnknown, reportRef: { ...reportRef }, recoveryRef: { ...recoveryRef },
    };
    const { events } = await invoke(supplied);
    supplied.reportRef.artifactId = id(99);
    supplied.recoveryRef.expectedbyteLength = '999';
    assert.deepEqual(events, [{ stage: 'cli', ...artifactUnknown, reportRef }]);
    assert(Object.isFrozen(events[0].reportRef));
    assert(Object.isFrozen(events[0].recoveryRef));
  });

  it('keeps absent-own-status results on the existing count-only path', async () => {
    const inherited = Object.create({ status: 'unknown' });
    inherited.count = '1';
    inherited.private = 'SYNTHETIC_PRIVATE_SENTINEL';
    assert.deepEqual(await invoke(inherited), {
      exit: 0, events: [{ stage: 'cli', code: 'COMPLETE', count: '1' }],
    });
  });
});

describe('9642 explicit resume constraint arguments', () => {
  const ref = JSON.stringify({
    artifactId: id(90), contentDigest: 'a'.repeat(64), cipherDigest: 'b'.repeat(64),
  });
  [
    ['explicit empty root constraint', ['--root-ref', '']],
    ['duplicate singleton intent', ['--intent-ref', ref]],
  ].forEach(([name, extra]) => {
    it(`rejects ${name} before identity, artifact or management I/O`, async () => {
      let touches = 0;
      const management = {
        get principal() {
          touches += 1;
          return undefined;
        },
        request: async () => {
          touches += 1;
          throw Error('Must not request');
        },
      };
      const commands = createMigrationCommands({ context: {}, management, journalBytes: 16384 });
      const events = [];
      const result = await runCli([
        'apply', '--intent-ref', ref, '--resume', '--reason', 'Synthetic import', ...extra,
      ], { commands, output: (value) => events.push(value) });
      assert.equal(result, 1);
      assert.deepEqual(events, [{ stage: 'cli', code: 'INVALID_INPUT' }]);
      assert.equal(touches, 0);
    });
  });
});

describe('one migration CLI and importer extension seam', () => {
  it('is unbound by default and prints no raw argument/error/environment', async () => {
    await Promise.all(([['export', '--wave-ref', id(1)], ['inventory'], ['freeze'], ['apply'], ['--token', 'SYNTHETIC_PRIVATE_SENTINEL']]).map(async (args) => {
      const events = [];

      // eslint-disable-next-line no-await-in-loop -- Keep each failure/output assertion local.
      assert.equal(await runCli(args, { output: (v) => events.push(v) }), 1);

      assert.equal(events.length, 1);

      assert.deepEqual(Object.keys(events[0]).sort(), ['code', 'stage']);

      assert(!JSON.stringify(events).includes('SYNTHETIC_PRIVATE_SENTINEL'));
    }));
  });

  it('validates a ledger without loading a protected payload or exposing its fields', async () => {
    const events = [];

    const { index } = reviewedLedger();

    assert.equal(await runCli(['ledger', 'validate', '--ledger', 'synthetic.json'], {
      loadLedger: async () => index, output: (v) => events.push(v),
    }), 0);

    assert.deepEqual(events, [{ stage: 'ledger', code: 'VALID', count: '0' }]);
  });

  it('projects names-only inventory with explicit incomplete status', async () => {
    const p = {
      status: 'complete', evidenceRef: id(1), sourceIdentityRef: id(2), names: [],
    };

    const events = [];

    const exit = await runCli(['inventory'], {
      output: (v) => events.push(v),
      namesSource: { listDistinctNames: async () => ({ ...p, status: 'blocked' }) },
      inventoryInputs: { environment: 'synthetic', inputs: { source: { ...p, names: [{ product: 'ASO', flagName: 'default_only' }] }, runtime: p, owner: p } },
    });

    assert.equal(exit, 0);

    assert.deepEqual(
      events,
      [{ stage: 'inventory', code: 'INCOMPLETE', names: [{ product: 'ASO', flagName: 'default_only' }] }],
    );
  });

  it('runs the actual exporter handler and emits only a sanitized manifest', async () => {
    const f = await protectedFixture();

    try {
      const s = await exportFixture();

      const events = [];

      assert.equal(await runCli(['export', '--wave-ref', id(88)], {
        ...s,
        loadWave: async (ref) => {
          assert.equal(ref, id(88));

          return s.wave;
        },
        artifactStore: f.store,
        output: (v) => events.push(v),
      }), 0);

      assert.equal(events[0].code, 'VALIDATED');

      assert.equal(f.stats.completes, 1);

      assert(!JSON.stringify(events).includes(s.wave.waveId));

      assert(!JSON.stringify(events).includes('synthetic_gate'));
    } finally {
      await f.close();
    }
  });

  ['dry-run', 'apply', 'verify'].forEach((name) => {
    it(`registers 9642 ${name} without destination writes in this package`, async () => {
      const events = [];

      let calls = 0;

      assert.equal(await runCli([name], {
        commands: [{
          name,
          execute: async () => {
            calls += 1;

            return { count: '1', private: 'SYNTHETIC_PRIVATE_SENTINEL' };
          },
        }],
        output: (v) => events.push(v),
      }), 0);

      assert.equal(calls, 1);

      assert.deepEqual(events, [{ stage: 'cli', code: 'COMPLETE', count: '1' }]);
    });
  });

  it('rejects reserved and duplicate handlers before any successful handler can run', async () => {
    let calls = 0;

    const execute = async () => {
      calls += 1;

      return { count: '1' };
    };

    const cases = [
      { command: 'export', commands: [{ name: 'export', execute }] },
      { command: 'apply', commands: [{ name: 'apply', execute }, { name: 'apply', execute }] },
    ];

    await Promise.all(cases.map(async ({ command, commands }) => {
      const events = [];

      assert.equal(await runCli([command], { commands, output: (v) => events.push(v) }), 1);

      assert.deepEqual(events, [{ stage: 'cli', code: 'INVALID_INPUT' }]);
    }));

    assert.equal(calls, 0);
  });

  it('sanitizes a registered extension failure independently of registration checks', async () => {
    const events = [];

    assert.equal(await runCli(['verify'], {
      commands: [{
        name: 'verify',
        execute: async () => {
          throw Error('SYNTHETIC_PRIVATE_SENTINEL');
        },
      }],
      output: (v) => events.push(v),
    }), 1);

    assert.deepEqual(events, [{ stage: 'cli', code: 'FAILED' }]);
  });

  it('lets the registered importer module parse its own arguments through the same CLI', async () => {
    const events = [];

    const exit = await runCli(['dry-run', '--record-ref', id(91)], {
      commands: [{
        name: 'dry-run',
        execute: async ({ argv }) => {
          assert.deepEqual(argv, ['--record-ref', id(91)]);

          return { count: '1' };
        },
      }],
      output: (v) => events.push(v),
    });

    assert.equal(exit, 0);

    assert.deepEqual(events, [{ stage: 'cli', code: 'COMPLETE', count: '1' }]);
  });

  it('runs the actual standalone CLI on an ordinary synthetic ledger file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'llmo-9641-cli-'));

    const path = join(root, 'ledger.json');

    try {
      await writeFile(path, JSON.stringify(reviewedLedger().index), { mode: 0o600 });

      const script = fileURLToPath(new URL('../../../tools/feature-flag-migration/cli.js', import.meta.url));

      const { stdout } = await promisify(execFile)(
        process.execPath,
        [script, 'ledger', 'validate', '--ledger', path],
        { env: { NODE_ENV: 'test', TZ: 'UTC' }, encoding: 'utf8', timeout: 3000 },
      );

      assert.deepEqual(JSON.parse(stdout), { stage: 'ledger', code: 'VALID', count: '0' });
    } finally {
      await unlink(path);

      await rmdir(root);
    }
  });

  it('rejects oversize/malformed file input and denies failed names access without raw output', async () => {
    const root = await mkdtemp(join(tmpdir(), 'llmo-9641-cli-'));

    const path = join(root, 'synthetic.json');

    try {
      const events = [];

      await writeFile(path, ' '.repeat(1048577), { mode: 0o600 });

      assert.equal(await runCli(['ledger', 'validate', '--ledger', path], {
        output: (v) => events.push(v),
      }), 1);

      assert.equal(events[0].code, 'BYTE_LIMIT');

      await writeFile(path, '{SYNTHETIC_PRIVATE_SENTINEL');

      assert.equal(await runCli(['ledger', 'validate', '--ledger', path], {
        output: (v) => events.push(v),
      }), 1);

      assert.equal(await runCli(['inventory'], {
        namesSource: {
          listDistinctNames: async () => {
            throw Error('SYNTHETIC_PRIVATE_SENTINEL');
          },
        },
        inventoryInputs: {},
        output: (v) => events.push(v),
      }), 1);

      assert.equal(events.at(-1).code, 'SOURCE_UNAVAILABLE');

      assert(!JSON.stringify(events).includes('SYNTHETIC_PRIVATE_SENTINEL'));
    } finally {
      await unlink(path);

      await rmdir(root);
    }
  });

  it('caps actual read bytes when an owned ledger grows after stat (TOCTOU)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'llmo-9641-cli-growth-'));

    const path = join(root, 'ledger.json');

    const limit = 1048576;

    let readFileCalls = 0;

    let delivered = 0;

    let maxAllocation = 0;

    let closes = 0;

    try {
      await writeFile(path, '', { mode: 0o600 });

      const opener = async (requested, flags) => {
        assert.equal(requested, path);

        assert.equal(flags, constants.O_RDONLY + constants.O_NONBLOCK);

        const file = await open(path, flags);

        return {
          async stat() {
            const beforeGrowth = await file.stat();

            assert.equal(beforeGrowth.size, 0);

            await appendFile(path, Buffer.alloc(limit + 17, 0x20));
            // Safe ~1MiB, not an OOM trial.

            return beforeGrowth;
          },
          async readFile() {
            readFileCalls += 1;

            return file.readFile();
          },
          async read(buffer, offset, length, position) {
            maxAllocation = Math.max(maxAllocation, buffer.byteLength);

            const result = await file.read(buffer, offset, length, position);

            delivered += result.bytesRead;

            return result;
          },
          async close() {
            closes += 1;

            await file.close();
          },
        };
      };

      await assert.rejects(() => readLedger(path, opener), { code: 'BYTE_LIMIT' });

      assert.equal(readFileCalls, 0, 'must not call the unbounded FileHandle.readFile path');

      assert.equal(delivered, limit + 1);

      assert(maxAllocation <= limit + 1);

      assert.equal(closes, 1);
    } finally {
      await unlink(path);

      await rmdir(root);
    }
  });

  it('handles short reads and EOF without trusting a zero-size stat hint', async () => {
    const expected = reviewedLedger().index;

    const source = Buffer.from(JSON.stringify(expected));

    let delivered = 0;

    let reads = 0;

    let closes = 0;

    const file = {
      stat: async () => ({ size: 0, isFile: () => true }),
      readFile: async () => source,
      async read(buffer, offset, length) {
        reads += 1;

        const bytesRead = Math.min(7, length, source.length - delivered);

        source.copy(buffer, offset, delivered, delivered + bytesRead);

        delivered += bytesRead;

        return { bytesRead, buffer };
      },
      async close() {
        closes += 1;
      },
    };

    assert.deepEqual(await readLedger('synthetic', async () => file), expected);

    assert(reads > 1, 'must use the actual bounded read loop, including EOF');

    assert.equal(delivered, source.length);

    assert.equal(closes, 1);
  });

  it('rejects unsupported nonregular zero-size input without attempting a read', async () => {
    let reads = 0;

    let closes = 0;

    const file = {
      stat: async () => ({ size: 0, isFile: () => false }),
      async readFile() {
        reads += 1;

        return Buffer.from(JSON.stringify(reviewedLedger().index));
      },
      async read() {
        reads += 1;

        throw Error('SYNTHETIC_UNEXPECTED_READ');
      },
      async close() {
        closes += 1;
      },
    };

    await assert.rejects(
      () => readLedger('synthetic', async () => file),
      { code: 'INVALID_INPUT' },
    );

    assert.equal(reads, 0);

    assert.equal(closes, 1);
  });

  it('accepts a real regular ledger at the exact byte ceiling', async () => {
    const root = await mkdtemp(join(tmpdir(), 'llmo-9641-cli-ceiling-'));

    const path = join(root, 'ledger.json');

    const expected = reviewedLedger().index;

    const text = JSON.stringify(expected);

    try {
      await writeFile(path, text + ' '.repeat(1048576 - Buffer.byteLength(text)), { mode: 0o600 });

      assert.deepEqual(await readLedger(path), expected);
    } finally {
      await unlink(path);

      await rmdir(root);
    }
  });

  it('review1: opens nonblocking before refusing an unsupported handle', async () => {
    let flags;

    let closes = 0;

    const opener = async (path, selected) => {
      flags = selected;

      return {
        stat: async () => ({ size: 0, isFile: () => false }),
        close: async () => {
          closes += 1;
        },
      };
    };

    await assert.rejects(
      () => readLedger('synthetic-nonregular', opener),
      { code: 'INVALID_INPUT' },
    );

    assert.equal(typeof flags, 'number');

    assert.equal(constants.O_RDONLY, 0);

    assert.equal(flags, constants.O_NONBLOCK);

    assert.equal(closes, 1);
  });

  it('review1: unknown completion exposes only its allocated recovery ID and client-derived pins', async () => {
    const f = await protectedFixture({ lostComplete: true });

    const source = await exportFixture();

    let allocated;
    const clientHash = createHash('sha256');
    let clientBytes = 0n;

    const begin = f.backend.beginCreate.bind(f.backend);

    f.backend.beginCreate = async (options) => {
      const pending = await begin(options);

      allocated = pending.artifactId;
      const write = pending.write.bind(pending);
      pending.write = async (data) => {
        clientHash.update(data);
        clientBytes += BigInt(data.length);
        return write(data);
      };
      return pending;
    };

    try {
      const events = [];

      assert.equal(await runCli(['export', '--wave-ref', id(99)], {
        ...source,
        loadWave: async () => source.wave,
        artifactStore: f.store,
        output: (event) => events.push(event),
      }), 1);

      assert.deepEqual(events, [{
        stage: 'artifact',
        code: 'ARTIFACT_UNKNOWN',
        recoveryRef: {
          allocatedartifactId: allocated,
          expectedcontentDigest: clientHash.digest('hex'),
          expectedbyteLength: clientBytes.toString(),
        },
      }]);

      assert.equal(f.stats.completes, 1);

      assert.equal(f.stats.aborts, 0);

      const readback = await f.store.openRecovery(events[0].recoveryRef);

      assert.equal(readback.artifactRef.artifactId, allocated);

      assert.deepEqual(Object.keys(readback).sort(), ['artifactRef', 'stream']);

      const chunks = [];

      for await (const chunk of readback.stream) {
        chunks.push(chunk);
      }

      assert(Buffer.concat(chunks).toString().includes('"kind":"validation"'));

      assert.equal(f.stats.completes, 1);

      assert.equal(f.stats.aborts, 0);

      assert(!JSON.stringify(events).includes('synthetic_gate'));

      assert(Object.isFrozen(events[0]));
      assert(Object.isFrozen(events[0].recoveryRef));
      assert.deepEqual(
        Object.keys(events[0].recoveryRef).sort(),
        ['allocatedartifactId', 'expectedbyteLength', 'expectedcontentDigest'],
      );
    } finally {
      await f.close();
    }
  });

  it('review1: emits COMPLETE names-only output only when every source is complete', async () => {
    const p = {
      status: 'complete', evidenceRef: id(1), sourceIdentityRef: id(2), names: [],
    };

    const events = [];

    assert.equal(await runCli(['inventory'], {
      namesSource: {
        listDistinctNames: async ({ environment }) => {
          assert.equal(environment, 'synthetic');

          return { ...p, names: [{ product: 'LLMO', flagName: 'synthetic' }] };
        },
      },
      inventoryInputs: { environment: 'synthetic', inputs: { source: p, runtime: p, owner: p } },
      output: (v) => events.push(v),
    }), 0);

    assert.deepEqual(events, [{
      stage: 'inventory',
      code: 'COMPLETE',
      names: [{ product: 'LLMO', flagName: 'synthetic' }],
    }]);
  });
  it('dispatches reconciliation through the same injected CLI without choosing an export operation', async () => {
    const events = [];
    const controller = new AbortController();
    let calls = 0;
    const candidate = {
      stage: 'ledger',
      code: 'CANDIDATE',
      count: '1',
      artifactRef: { artifactId: id(801), contentDigest: 'a'.repeat(64), cipherDigest: 'b'.repeat(64) },
      cleanup: 'complete',
    };
    const result = await runCli(['ledger', 'reconcile', '--input-ref', id(800)], {
      signal: controller.signal,
      reconcile: async (ref, { signal }) => {
        calls += 1;
        assert.equal(ref, id(800));
        assert.equal(signal, controller.signal);
        return candidate;
      },
      exportApprovedWave: async () => {
        throw Error('unexpected export');
      },
      output: (v) => events.push(v),
    });
    assert.equal(result, 0);
    assert.equal(calls, 1);
    assert.deepEqual(events, [candidate]);
  });

  it('requires an input reference and bound reconciliation callback without argument/error leakage', async () => {
    for (const args of [['ledger', 'reconcile'], ['ledger', 'reconcile', '--input-ref', 'SYNTHETIC_PRIVATE_SENTINEL'],
      ['ledger', 'reconcile', '--input-ref', id(800)],
      ['ledger', 'reconcile', '--input-ref', id(800), '--wave-ref', id(1)]]) {
      const events = [];
      // eslint-disable-next-line no-await-in-loop -- Keep each failure/output assertion local.
      assert.equal(await runCli(args, { output: (v) => events.push(v) }), 1);
      assert.deepEqual(Object.keys(events[0]).sort(), ['code', 'stage']);
      assert(!JSON.stringify(events).includes('SYNTHETIC_PRIVATE_SENTINEL'));
    }
  });

  it('rejects arbitrary reconciliation callback output rather than logging it', async () => {
    for (const value of [
      { stage: 'ledger', code: 'CANDIDATE', count: { target: 'SYNTHETIC_PRIVATE_SENTINEL' } },
      {
        stage: 'ledger', code: 'CANDIDATE', count: '1', artifactRef: { artifactId: id(1), contentDigest: 'a'.repeat(64), cipherDigest: 'b'.repeat(64) }, cleanup: 'complete', rawReceipt: 'SYNTHETIC_PRIVATE_SENTINEL',
      },
    ]) {
      const events = [];
      // eslint-disable-next-line no-await-in-loop -- Keep each malformed callback assertion local.
      assert.equal(await runCli(['ledger', 'reconcile', '--input-ref', id(800)], {
        reconcile: async () => value, output: (v) => events.push(v),
      }), 1);
      assert(!JSON.stringify(events).includes('SYNTHETIC_PRIVATE_SENTINEL'));
      assert.equal(events[0].code, 'INVALID_RESPONSE');
    }
  });

  it('uses the explicit authorized composition export callback without falling back to primitive bindings', async () => {
    const f = await protectedFixture();
    try {
      const source = await exportFixture();
      const manifest = await exportWave({ ...source, artifactStore: f.store });
      const events = [];
      let calls = 0;
      const candidate = {
        stage: 'ledger',
        code: 'CANDIDATE',
        count: '1',
        cleanup: 'complete',
        artifactRef: { artifactId: id(800), contentDigest: 'c'.repeat(64), cipherDigest: 'd'.repeat(64) },
        manifest,
      };
      assert.equal(await runCli(['export', '--wave-ref', id(88)], {
        exportApprovedWave: async (ref) => {
          calls += 1;
          assert.equal(ref, id(88));
          return candidate;
        },
        loadWave: async () => {
          throw Error('primitive fallback must not execute');
        },
        output: (v) => events.push(v),
      }), 0);
      assert.equal(calls, 1);
      assert.deepEqual(events, [{ ...candidate, stage: 'export', code: 'VALIDATED' }]);
    } finally {
      await f.close();
    }
  });

  it('never forwards an untrusted public retained-export property or arbitrary failure metadata', async () => {
    const pins = Object.freeze({
      allocatedartifactId: id(890),
      expectedcontentDigest: 'a'.repeat(64),
      expectedbyteLength: '12',
    });
    const ref = Object.freeze({
      artifactId: id(891), contentDigest: 'b'.repeat(64), cipherDigest: 'c'.repeat(64),
    });
    for (const error of [
      Object.assign(new MigrationError('ledger', 'BYTE_LIMIT'), {
        retainedExportRef: ref, rawReceipt: 'SYNTHETIC_PRIVATE_SENTINEL',
      }),
      Object.assign(new MigrationError('artifact', 'ARTIFACT_UNKNOWN', pins), {
        retainedExportRef: ref, rawReceipt: 'SYNTHETIC_PRIVATE_SENTINEL',
      }),
      Object.assign(new Error('SYNTHETIC_PRIVATE_SENTINEL'), { retainedExportRef: ref }),
    ]) {
      const events = [];
      // eslint-disable-next-line no-await-in-loop -- Independent bounded error variants.
      assert.equal(await runCli(['export', '--wave-ref', id(88)], {
        exportApprovedWave: async () => {
          throw error;
        },
        output: (value) => events.push(value),
      }), 1);
      assert.deepEqual(events, [safeFailure(error)]);
      assert(Object.isFrozen(events[0]));
      assert.equal(Object.hasOwn(events[0], 'retainedExportRef'), false);
      assert(!JSON.stringify(events).includes('SYNTHETIC_PRIVATE_SENTINEL'));
    }
  });
});
