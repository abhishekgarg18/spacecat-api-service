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
// Synthetic compatible store only; no production key/cloud/access/retention binding.
import {
  createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID,
} from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  chmod, mkdtemp, open, readFile, readdir, rmdir, stat, unlink, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createArtifactStore } from '../../../tools/feature-flag-migration/artifact-store.js';

export
const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
export
const policy = Object.freeze({
  policyRef: id(1), encryptionRef: id(2), accessRef: id(3), retentionRef: id(4),
});

export async function protectedFixture(options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'llmo-9641-synthetic-'));

  const key = randomBytes(32);

  const receipts = new Map();

  const stats = {
    writes: 0,
    pendingWrites: 0,
    maxPendingWrites: 0,
    maxChunkBytes: 0,
    completes: 0,
    aborts: 0,
    reads: 0,
    recoveries: 0,
    openVerifiedCalls: 0,
  };

  const backend = {
    async beginCreate({ policy: requested }) {
      assert.deepEqual(requested, policy);

      if (options.denyWrite) {
        throw Error('SYNTHETIC_PRIVATE_SENTINEL');
      }

      const artifactId = randomUUID();

      const path = join(root, artifactId);

      const file = await open(path, 'wx', 0o600);

      const nonce = randomBytes(12);

      const cipher = createCipheriv('aes-256-gcm', key, nonce);

      const cipherHash = createHash('sha256');
      const storedHash = createHash('sha256');
      let storedByteLength = 0n;

      const put = async (data) => {
        await file.write(data);

        cipherHash.update(data);
      };

      await put(nonce);

      return {
        artifactId,
        async write(data) {
          stats.writes += 1;

          stats.pendingWrites += 1;

          stats.maxPendingWrites = Math.max(stats.maxPendingWrites, stats.pendingWrites);

          stats.maxChunkBytes = Math.max(stats.maxChunkBytes, data.length);

          try {
            if (options.slow) {
              await new Promise((resolve) => {
                setImmediate(resolve);
              });
            }

            // Deliberately faulty storage is opt-in and test-only. Metadata below
            // describes the bytes actually encrypted, not the producer's request.
            const stored = options.storePlaintext === undefined
              ? data : Buffer.from(options.storePlaintext, 'utf8');
            storedHash.update(stored);
            storedByteLength += BigInt(stored.length);
            await put(cipher.update(stored));
          } finally {
            stats.pendingWrites -= 1;
          }
        },
        async complete({ contentDigest, byteLength }) {
          await put(cipher.final());

          await put(cipher.getAuthTag());

          await file.close();

          await chmod(path, 0o400);

          const actualContentDigest = storedHash.digest('hex');
          const actualByteLength = storedByteLength.toString();
          if (options.storePlaintext === undefined) {
            assert.equal(contentDigest, actualContentDigest);
            assert.equal(byteLength, actualByteLength);
          }
          const receipt = {
            artifactId,
            ...policy,
            contentDigest: actualContentDigest,
            byteLength: actualByteLength,
            cipherDigest: cipherHash.digest('hex'),
            state: 'retained',
          };

          receipts.set(artifactId, receipt);

          stats.completes += 1;

          if (options.lostComplete) {
            throw Error('SYNTHETIC_PRIVATE_SENTINEL');
          }

          if (options.wrongArtifactId) {
            return { ...receipt, artifactId: id(99) };
          }

          if (options.wrongDigest) {
            return { ...receipt, contentDigest: 'f'.repeat(64) };
          }

          if (options.wrongLength) {
            return { ...receipt, byteLength: (BigInt(byteLength) + 1n).toString() };
          }

          return options.badReceipt ? { ...receipt, retentionRef: id(99) } : receipt;
        },
        async abort() {
          stats.aborts += 1;

          await file.close();

          await unlink(path);
        },
      };
    },
    async recoverReference(reference, { policy: requested }) {
      assert.deepEqual(requested, policy);

      if (options.denyRead || options.denyRecovery) {
        throw Error('SYNTHETIC_PRIVATE_SENTINEL');
      }

      const receipt = receipts.get(options.recoverAs || reference.artifactId);

      assert(receipt);

      stats.recoveries += 1;

      return { ...receipt };
    },
    async openVerified(reference, { policy: requested }) {
      stats.openVerifiedCalls += 1;
      if (options.denyRead) {
        throw Error('SYNTHETIC_PRIVATE_SENTINEL');
      }

      assert.deepEqual(requested, policy);

      const receipt = receipts.get(reference.artifactId);

      assert(receipt);

      assert.deepEqual(reference, {
        artifactId: receipt.artifactId,
        contentDigest: receipt.contentDigest,
        cipherDigest: receipt.cipherDigest,
      });

      const path = join(root, receipt.artifactId);

      const { size } = await stat(path);

      assert(size >= 28);

      const file = await open(path, 'r');

      const nonce = Buffer.alloc(12);

      const tag = Buffer.alloc(16);

      try {
        await file.read(nonce, 0, 12, 0);

        await file.read(tag, 0, 16, size - 16);
      } finally {
        await file.close();
      }

      const cipherHash = createHash('sha256');

      for await (const part of createReadStream(path)) {
        cipherHash.update(part);
      }

      assert.equal(cipherHash.digest('hex'), receipt.cipherDigest);

      const decode = async function* () {
        const decipher = createDecipheriv('aes-256-gcm', key, nonce);

        decipher.setAuthTag(tag);

        if (size > 28) {
          for await (const part of createReadStream(path, { start: 12, end: size - 17 })) {
            yield decipher.update(part);
          }
        }

        yield decipher.final();
      };
      // Test double assumes no concurrent mutation across both passes.
      // chmod is hygiene, not adversarial immutability proof. Real binding: 9644.
      // Authenticate the entire assumed-immutable test object before returning plaintext.

      const contentHash = createHash('sha256');

      let bytes = 0n;

      for await (const part of decode()) {
        contentHash.update(part);

        bytes += BigInt(part.length);
      }

      assert.equal(contentHash.digest('hex'), receipt.contentDigest);

      assert.equal(bytes.toString(), receipt.byteLength);

      stats.reads += 1;

      return decode();
    },
  };

  return {
    store: createArtifactStore({ backend, policy }),
    backend,
    root,
    stats,
    receipts,
    async corrupt(artifactId) {
      const path = join(root, artifactId);

      await chmod(path, 0o600);

      await writeFile(path, 'SYNTHETIC_CORRUPTION');
    },
    async close() {
      await Promise.all((await readdir(root)).map(async (name) => {
        await unlink(join(root, name));
      }));

      await rmdir(root);

      key.fill(0);
    },
  };
}

/** Independent synthetic source; production exporter is never stubbed. */
export async function exportFixture(options = {}) {
  const fixture = JSON.parse(await readFile(new URL('../../../tools/feature-flag-migration/fixtures/legacy-export-pages.json', import.meta.url), 'utf8'));

  const texts = options.rowTexts || fixture.rowTexts;

  const rows = texts.map((t) => JSON.parse(t));

  const counts = {
    total: String(rows.length),
    true: String(rows.filter((x) => x[5]).length),
    false: String(rows.filter((x) => !x[5]).length),
    brand: String(rows.filter((x) => x[2] !== null).length),
    organization: String(rows.filter((x) => x[2] === null).length),
  };

  let hash = createHash('sha256').update('legacy-ff-rows-v1').digest();

  texts.forEach((text) => {
    hash = createHash('sha256').update(hash)
      .update(createHash('sha256').update(text).digest()).digest();
  });

  if (!options.rowTexts) {
    assert.equal(hash.toString('hex'), fixture.datasetDigest);
  }

  const wave = {
    waveId: id(401),
    expectedEpoch: '1',
    manifestDigest: 'a'.repeat(64),
    pageRows: options.pageRows || 2,
    sourceIdentityRef: id(402),
    keys: [{ product: 'LLMO', flagName: 'synthetic_gate' }],
  };

  const descriptor = {
    status: 'ok',
    exportId: id(403),
    waveId: wave.waveId,
    epoch: '1',
    manifestDigest: wave.manifestDigest,
    counts,
    datasetDigest: hash.toString('hex'),
    sourceFingerprint: 'b'.repeat(64),
    fenceFingerprint: 'c'.repeat(64),
    capturePgSnapshot: '10:10:',
    serverVersion: 160016,
    rowEncoding: 'legacy-rows-v1',
    pageRows: wave.pageRows,
    responseByteLimit: 1048576,
  };

  const requests = [];

  const key = (row) => ({ product: row[3], flagName: row[4], id: row[0] });

  const writerSource = {
    sourceIdentityRef: wave.sourceIdentityRef,
    async rpc(path, body) {
      if (options.recordRequests !== false) {
        requests.push({ path, body });
      }

      assert.deepEqual(Object.keys(body), ['p_request']);

      assert.equal(body.p_request.interfaceVersion, '1');

      const op = path.slice('/rpc/wrpc_legacy_ff_export_'.length);

      let answer;

      if (op === 'begin') {
        answer = structuredClone(descriptor);
      } else

        if (op === 'validate') {
          answer = { ...structuredClone(descriptor), valid: true };
        } else {
          assert.equal(op, 'page');

          const { cursor } = body.p_request;

          const start = cursor === null ? 0 : rows.findIndex((x) => x[0] === cursor.id) + 1;

          const end = Math.min(
            start + Math.min(wave.pageRows, options.rowsPerPage || wave.pageRows),
            rows.length,
          );

          const payload = `[${texts.slice(start, end).join(',')}]`;

          answer = {
            status: 'ok',
            exportId: descriptor.exportId,
            waveId: wave.waveId,
            epoch: descriptor.epoch,
            cursor,
            nextCursor: end > start ? key(rows[end - 1]) : null,
            eof: end === rows.length,
            count: end - start,
            payload,
            payloadDigest: createHash('sha256').update(payload).digest('hex'),
          };
        }

      if (options.mutate) {
        answer = await options.mutate(op, answer, body.p_request);
      }

      return answer instanceof Response ? answer : new Response(JSON.stringify(answer));
    },
  };

  return {
    wave, writerSource, descriptor, requests, rowTexts: texts,
  };
}

export function reviewedLedger() {
  const refs = (keys) => Object.fromEntries(keys.map((k, i) => [k, id(500 + i)]));

  const record = {
    recordId: id(50),
    environment: 'synthetic',
    source: { product: 'LLMO', flagName: 'synthetic_gate', sourceIdentityRef: id(51) },
    ownerRef: id(52),
    disposition: 'migrate',
    consumers: [{
      repo: 'synthetic-repo',
      path: 'example.js',
      commit: 'a'.repeat(40),
      role: 'reader',
      contextRef: id(53),
      semanticsRef: id(54),
      deploymentRef: id(55),
    }],
    semantics: refs(['contextsRef', 'compoundRef', 'defaultsRef', 'falseRef', 'absenceRef', 'errorRef',
      'cacheLifetimeRef', 'disabledEffectRef', 'prerequisitesRef']),
    newContract: {
      fullName: 'synthetic.gate',
      type: 'boolean',
      defaultValue: false,
      disabledValue: false,
      contextRef: id(56),
      authRef: id(57),
      mappingRef: id(58),
      differencesRef: id(59),
    },
    execution: refs(['waveRef', 'datesRef', 'sourceArtifactRef', 'canaryRef', 'rollbackRef', 'drainRef',
      'expectedNewStateRef', 'receiptsRef', 'freezeRef']),
    review: { status: 'approved', reference: id(60) },
    cleanupOwnerRef: id(61),
  };

  const index = {
    schemaVersion: '1',
    environment: 'synthetic',
    sources: Object.fromEntries(
      ['stored', 'source', 'runtime', 'owner'].map((k) => [k, { status: 'complete', evidenceRef: id(62) }]),
    ),
    records: [],
  };

  return { index, record };
}
