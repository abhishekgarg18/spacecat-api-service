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
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'mocha';
import { createArtifactStore } from '../../../tools/feature-flag-migration/artifact-store.js';
import { exportWave } from '../../../tools/feature-flag-migration/export.js';
import {
  safeFailure, MigrationError, isId, isDigest,
} from '../../../tools/feature-flag-migration/ledger.js';
import {
  protectedFixture, policy, id, exportFixture,
} from '../../fixtures/feature-flag-migration/protected-store.js';

describe('migration protected artifact interface', () => {
  it('has no unbound or plaintext backend fallback', () => {
    assert.throws(() => createArtifactStore({}), { code: 'ARTIFACT_POLICY' });

    assert.throws(() => createArtifactStore({ policy }), { code: 'BINDING_UNAVAILABLE' });
  });

  it('actually encrypts synthetic data and authenticates before reads', async () => {
    const f = await protectedFixture();

    try {
      const pending = await f.store.beginCreate();

      await pending.write('SYNTHETIC_PRIVATE_SENTINEL😀');

      const receipt = await pending.complete();

      const encrypted = await readFile(join(f.root, receipt.artifactId));

      assert.equal(encrypted.includes(Buffer.from('SYNTHETIC_PRIVATE_SENTINEL')), false);

      const stream = await f.store.openVerified(receipt);

      const chunks = [];

      for await (const chunk of stream) {
        chunks.push(chunk);
      }

      assert.equal(Buffer.concat(chunks).toString(), 'SYNTHETIC_PRIVATE_SENTINEL😀');

      await f.corrupt(receipt.artifactId);

      await assert.rejects(() => f.store.openVerified(receipt), { code: 'ARTIFACT_INTEGRITY' });
    } finally {
      await f.close();
    }
  });

  for (const option of ['denyWrite', 'badReceipt', 'lostComplete', 'denyRead']) {
    it(`fails closed for ${option}`, async () => {
      const f = await protectedFixture({ [option]: true });

      try {
        if (option === 'denyWrite') {
          await assert.rejects(() => f.store.beginCreate());
        } else {
          const p = await f.store.beginCreate();

          await p.write('synthetic');

          if (option === 'denyRead') {
            const receipt = await p.complete();

            await assert.rejects(() => f.store.openVerified(receipt));
          } else {
            await assert.rejects(() => p.complete(), { code: option === 'lostComplete' ? 'ARTIFACT_UNKNOWN' : 'ARTIFACT_INTEGRITY' });

            await p.abort();

            assert.equal(f.stats.aborts, 0);
            // May already be retained.
          }
        }
      } finally {
        await f.close();
      }
    });
  }

  it('aborts only an owned pending write and awaits backpressure', async () => {
    const f = await protectedFixture({ slow: true });

    try {
      const p = await f.store.beginCreate();

      await p.write('one');

      await p.write('two');

      await p.abort();

      await p.abort();

      assert.equal(f.stats.maxPendingWrites, 1);

      assert.equal(f.stats.aborts, 1);

      assert.deepEqual(await readdir(f.root), []);

      await assert.rejects(() => p.write('after-abort'));
    } finally {
      await f.close();
    }
  });

  it('opens by the ordinary opaque reference without copying protected storage receipts to logs', async () => {
    const f = await protectedFixture();

    try {
      const p = await f.store.beginCreate();

      await p.write('synthetic protected evidence');

      const receipt = await p.complete();

      const reference = {
        artifactId: receipt.artifactId,
        contentDigest: receipt.contentDigest,
        cipherDigest: receipt.cipherDigest,
      };

      const chunks = [];

      for await (const chunk of await f.store.openVerified(reference)) {
        chunks.push(chunk);
      }

      assert.equal(Buffer.concat(chunks).toString(), 'synthetic protected evidence');

      await assert.rejects(() => f.store.openVerified({ ...reference, contentDigest: 'a'.repeat(64) }));
    } finally {
      await f.close();
    }
  });

  for (const option of ['wrongArtifactId', 'wrongDigest', 'wrongLength']) {
    it(`review1: isolates receipt byte binding ${option} without a policy failure`, async () => {
      const f = await protectedFixture({ [option]: true });

      try {
        const pending = await f.store.beginCreate();

        await pending.write('synthetic receipt binding');

        let error;

        try {
          await pending.complete();
        } catch (caught) {
          error = caught;
        }

        assert.equal(error?.code, 'ARTIFACT_INTEGRITY');

        assert.deepEqual(safeFailure(error), {
          stage: 'artifact',
          code: 'ARTIFACT_INTEGRITY',
        });

        assert.notEqual(pending.artifactId, id(99));

        await pending.abort();

        assert.equal(f.stats.aborts, 0);

        const source = await exportFixture();

        await assert.rejects(
          () => exportWave({ ...source, artifactStore: f.store }),
          { code: 'ARTIFACT_INTEGRITY' },
        );

        assert.equal(f.stats.completes, 2);

        assert.equal(f.stats.aborts, 0);
      } finally {
        await f.close();
      }
    });
  }

  it('review1: recovery remains authorized and missing/corrupt objects do not expose plaintext', async () => {
    const denied = await protectedFixture({ lostComplete: true, denyRecovery: true });

    const corrupt = await protectedFixture({ lostComplete: true });

    try {
      const exercise = async (fixture) => {
        const pending = await fixture.store.beginCreate();

        await pending.write('SYNTHETIC_PRIVATE_SENTINEL');

        let error;

        try {
          await pending.complete();
        } catch (caught) {
          error = caught;
        }

        assert.equal(error.code, 'ARTIFACT_UNKNOWN');

        return error.recoveryRef;
      };

      const deniedRef = await exercise(denied);

      await assert.rejects(() => denied.store.openRecovery(deniedRef), { code: 'ARTIFACT_INTEGRITY' });

      assert.equal(denied.stats.reads, 0);

      const corruptRef = await exercise(corrupt);

      await corrupt.corrupt(corruptRef.allocatedartifactId);

      await assert.rejects(() => corrupt.store.openRecovery(corruptRef), { code: 'ARTIFACT_INTEGRITY' });

      await assert.rejects(
        () => corrupt.store.openRecovery({ ...corruptRef, allocatedartifactId: id(999) }),
        { code: 'ARTIFACT_INTEGRITY' },
      );

      assert.equal(corrupt.stats.reads, 0);

      assert.equal(denied.stats.aborts + corrupt.stats.aborts, 0);

      const untrusted = Object.assign(
        Error('SYNTHETIC_PRIVATE_SENTINEL'),
        { recoveryRef: { artifactId: id(999) } },
      );

      assert.deepEqual(safeFailure(untrusted), { stage: 'cli', code: 'FAILED' });
    } finally {
      await denied.close();

      await corrupt.close();
    }
  });

  it('review1: recovery metadata cannot select a different retained object', async () => {
    const options = { lostComplete: true };
    const f = await protectedFixture(options);
    try {
      const p = await f.store.beginCreate();
      await p.write('synthetic identical object bytes');
      let firstError;
      try {
        await p.complete();
      } catch (caught) {
        firstError = caught;
      }
      const other = await f.store.beginCreate();
      await other.write('synthetic identical object bytes');
      let otherError;
      try {
        await other.complete();
      } catch (caught) {
        otherError = caught;
      }
      assert.notEqual(
        firstError.recoveryRef.allocatedartifactId,
        otherError.recoveryRef.allocatedartifactId,
      );
      assert.equal(
        firstError.recoveryRef.expectedcontentDigest,
        otherError.recoveryRef.expectedcontentDigest,
      );
      assert.equal(
        firstError.recoveryRef.expectedbyteLength,
        otherError.recoveryRef.expectedbyteLength,
      );
      options.recoverAs = otherError.recoveryRef.allocatedartifactId;
      await assert.rejects(
        () => f.store.openRecovery(firstError.recoveryRef),
        { code: 'ARTIFACT_INTEGRITY' },
      );
      assert.equal(f.stats.recoveries, 1);
      assert.equal(f.stats.reads, 0);
      assert.equal(f.stats.openVerifiedCalls, 0);
      assert.equal(f.stats.aborts, 0);
    } finally { await f.close(); }
  });
  it('review2: late stream errors are sanitized after actual whole-object authentication', async () => {
    const f = await protectedFixture();
    try {
      const pending = await f.store.beginCreate();
      await pending.write('synthetic authenticated object');
      const receipt = await pending.complete();
      const verify = f.backend.openVerified.bind(f.backend);
      f.backend.openVerified = async (...args) => {
        const authenticated = await verify(...args);
        return (async function* faultyTransport() {
          for await (const chunk of authenticated) {
            if (chunk.byteLength > 0) {
              yield chunk;
              throw Error('SYNTHETIC_PRIVATE_SENTINEL');
            }
          }
        }());
      };
      const stream = await f.store.openVerified(receipt);
      assert.equal(f.stats.reads, 1);
      let bytes = 0;
      await assert.rejects(async () => {
        for await (const chunk of stream) {
          bytes += chunk.byteLength;
        }
      }, (error) => {
        assert.deepEqual(safeFailure(error), { stage: 'artifact', code: 'ARTIFACT_INTEGRITY' });
        assert(!String(error).includes('SYNTHETIC_PRIVATE_SENTINEL'));
        return true;
      });
      assert(bytes > 0);
      assert.equal(f.stats.completes, 1);
      assert.equal(f.stats.aborts, 0);
    } finally { await f.close(); }
  });
  for (const lostComplete of [false, true]) {
    it(`review3: rejects real self-consistent substituted storage; lost reply=${lostComplete}`, async () => {
      const intended = 'synthetic intended A';
      const stored = 'synthetic replaced B';
      assert.equal(Buffer.byteLength(intended), Buffer.byteLength(stored));
      const f = await protectedFixture({ storePlaintext: stored, lostComplete });
      try {
        const pending = await f.store.beginCreate();
        await pending.write(intended);
        let error;
        try {
          await pending.complete();
        } catch (caught) {
          error = caught;
        }
        if (lostComplete) {
          assert.equal(error.code, 'ARTIFACT_UNKNOWN');
          await assert.rejects(
            () => f.store.openRecovery(error.recoveryRef),
            { code: 'ARTIFACT_INTEGRITY' },
          );
          assert.equal(f.stats.reads, 0);
          assert.equal(f.stats.openVerifiedCalls, 0);
        } else {
          assert.equal(error.code, 'ARTIFACT_INTEGRITY');
          assert.equal(error.recoveryRef, undefined);
        }
        assert.equal(f.stats.completes, 1);
        await pending.abort();
        assert.equal(f.stats.aborts, 0);
        // Independent backend oracle proves retained ciphertext/metadata really
        // authenticate the wrong plaintext; no fake return-receipt-only setup.
        const actual = await f.backend.recoverReference(
          { artifactId: pending.artifactId },
          { policy },
        );
        const reference = {
          artifactId: actual.artifactId,
          contentDigest: actual.contentDigest,
          cipherDigest: actual.cipherDigest,
        };
        const chunks = [];
        for await (const chunk of await f.backend.openVerified(reference, { policy })) {
          chunks.push(chunk);
        }
        assert.equal(Buffer.concat(chunks).toString(), stored);
        assert.notEqual(Buffer.concat(chunks).toString(), intended);
      } finally { await f.close(); }
    });
  }

  it('review3: client pins independently bind digest and byte length before any backend open', async () => {
    const f = await protectedFixture({ lostComplete: true });
    try {
      const p = await f.store.beginCreate();
      await p.write('synthetic client-pinned object');
      let error;
      try {
        await p.complete();
      } catch (caught) {
        error = caught;
      }
      const ref = error.recoveryRef;
      assert(Object.isFrozen(ref));
      const badRefs = [
        { ...ref, expectedcontentDigest: 'f'.repeat(64) },
        { ...ref, expectedbyteLength: (BigInt(ref.expectedbyteLength) + 1n).toString() },
        { ...ref, allocatedartifactId: id(999) },
      ];
      await Promise.all(badRefs.map((bad) => assert.rejects(
        () => f.store.openRecovery(bad),
        { code: 'ARTIFACT_INTEGRITY' },
      )));
      assert.equal(f.stats.openVerifiedCalls, 0);
      assert.equal(f.stats.reads, 0);
      const good = await f.store.openRecovery(ref);
      const chunks = [];
      for await (const chunk of good.stream) {
        chunks.push(chunk);
      }
      assert.equal(Buffer.concat(chunks).toString(), 'synthetic client-pinned object');
      assert.equal(f.stats.completes, 1);
      assert.equal(f.stats.aborts, 0);
    } finally { await f.close(); }
  });

  it('review3: failure output freezes only exact client-derived recovery fields', async () => {
    const f = await protectedFixture({ lostComplete: true });
    try {
      const p = await f.store.beginCreate();
      const plaintext = Buffer.from('synthetic output pins');
      await p.write(plaintext);
      let error;
      try {
        await p.complete();
      } catch (caught) {
        error = caught;
      }
      const result = safeFailure(error);
      assert(Object.isFrozen(result));
      assert(Object.isFrozen(result.recoveryRef));
      assert.deepEqual(
        Object.keys(result.recoveryRef).sort(),
        ['allocatedartifactId', 'expectedbyteLength', 'expectedcontentDigest'],
      );
      assert.equal(result.recoveryRef.allocatedartifactId, p.artifactId);
      assert(isId(result.recoveryRef.allocatedartifactId));
      assert(isDigest(result.recoveryRef.expectedcontentDigest));
      assert.equal(result.recoveryRef.expectedbyteLength, String(plaintext.length));
      const forged = Object.assign(Error('SYNTHETIC_PRIVATE_SENTINEL'), {
        stage: 'artifact',
        code: 'ARTIFACT_UNKNOWN',
        recoveryRef: result.recoveryRef,
        rawReceipt: 'SYNTHETIC_PRIVATE_SENTINEL',
        target: id(999),
      });
      assert.deepEqual(safeFailure(forged), { stage: 'cli', code: 'FAILED' });
      const extra = new MigrationError(
        'artifact',
        'ARTIFACT_UNKNOWN',
        { ...result.recoveryRef, rawReceipt: 'SYNTHETIC_PRIVATE_SENTINEL' },
      );
      assert.deepEqual(safeFailure(extra), { stage: 'artifact', code: 'ARTIFACT_UNKNOWN' });
      await assert.rejects(() => f.store.openRecovery({
        ...result.recoveryRef,
        rawReceipt: 'SYNTHETIC_PRIVATE_SENTINEL',
      }), { code: 'ARTIFACT_INTEGRITY' });
      assert.equal(f.stats.openVerifiedCalls, 0);
    } finally { await f.close(); }
  });
});
