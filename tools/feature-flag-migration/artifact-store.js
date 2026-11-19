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
import { createHash } from 'node:crypto';
import {
  hasKeys, isDigest, isId, frozenRecoveryRef, MigrationError, requireThat,
} from './ledger.js';

const POLICY_KEYS = ['policyRef', 'encryptionRef', 'accessRef', 'retentionRef'];
const RECEIPT_KEYS = ['artifactId', ...POLICY_KEYS, 'contentDigest', 'cipherDigest', 'byteLength', 'state'];

function checkPolicy(policy) {
  requireThat(
    hasKeys(policy, POLICY_KEYS) && POLICY_KEYS.every((k) => isId(policy[k])),
    'ARTIFACT_POLICY',
    'artifact',
  );
}

function checkReceipt(receipt, policy) {
  requireThat(hasKeys(receipt, RECEIPT_KEYS) && isId(receipt.artifactId)
    && isDigest(receipt.contentDigest) && isDigest(receipt.cipherDigest)
    && typeof receipt.byteLength === 'string' && /^(0|[1-9][0-9]*)$/.test(receipt.byteLength) && receipt.state === 'retained'
    && POLICY_KEYS.every((k) => receipt[k] === policy[k]), 'ARTIFACT_POLICY', 'artifact');
}

function safeStream(stream, signal) {
  requireThat(
    stream && typeof stream[Symbol.asyncIterator] === 'function',
    'ARTIFACT_INTEGRITY',
    'artifact',
  );

  return (async function* guardedStream() {
    try {
      for await (const chunk of stream) {
        signal?.throwIfAborted();

        yield chunk;
      }
    } catch {
      throw new MigrationError('artifact', 'ARTIFACT_INTEGRITY');
    }
  }());
}

/**
 * No backend is constructed here. The supplied backend owns actual encryption,
 * authorized access and retained create-only storage under its reviewed binding.
 * These receipt checks do not qualify a deployed backend or confer authority.
 */
export function createArtifactStore({ backend, policy }) {
  checkPolicy(policy);

  requireThat(backend && typeof backend.beginCreate === 'function'
    && typeof backend.openVerified === 'function'
    && typeof backend.recoverReference === 'function', 'BINDING_UNAVAILABLE', 'artifact');

  const boundPolicy = Object.freeze({ ...policy });

  return Object.freeze({
    async beginCreate({ signal } = {}) {
      let pending;

      try {
        signal?.throwIfAborted();

        pending = await backend.beginCreate({ policy: boundPolicy, signal });

        requireThat(
          pending && isId(pending.artifactId) && typeof pending.write === 'function'
          && typeof pending.complete === 'function' && typeof pending.abort === 'function',
          'ARTIFACT_POLICY',
          'artifact',
        );
      } catch {
        throw new MigrationError('artifact', 'ARTIFACT_FAILED');
      }

      const allocatedId = pending.artifactId;

      let phase = 'open';

      let bytes = 0n;

      const digest = createHash('sha256');

      return Object.freeze({
        artifactId: allocatedId,
        async write(chunk) {
          requireThat(
            phase === 'open' && (typeof chunk === 'string' || Buffer.isBuffer(chunk)),
            'ARTIFACT_FAILED',
            'artifact',
          );

          const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');

          try {
            signal?.throwIfAborted();

            await pending.write(data, { signal });
            // Backpressure: never queue the next page.

            digest.update(data);

            bytes += BigInt(data.length);
          } catch {
            throw new MigrationError('artifact', 'ARTIFACT_FAILED');
          }
        },
        async complete() {
          requireThat(phase === 'open', 'ARTIFACT_UNKNOWN', 'artifact');

          signal?.throwIfAborted();

          phase = 'completing';

          const contentDigest = digest.digest('hex');

          const expectedByteLength = bytes.toString();
          const recoveryRef = Object.freeze({
            allocatedartifactId: allocatedId,
            expectedcontentDigest: contentDigest,
            expectedbyteLength: expectedByteLength,
          });
          let receipt;
          try {
            receipt = await pending.complete({
              contentDigest,
              byteLength: expectedByteLength,
              signal,
            });
          } catch {
            phase = 'unknown';
            // Commit outcome is uncertain; retain locally pinned intent for readback.
            throw new MigrationError('artifact', 'ARTIFACT_UNKNOWN', recoveryRef);
          }
          try {
            checkReceipt(receipt, boundPolicy);
            requireThat(receipt.artifactId === allocatedId
              && receipt.contentDigest === contentDigest
              && receipt.byteLength === expectedByteLength, 'ARTIFACT_INTEGRITY', 'artifact');
          } catch {
            phase = 'unknown';
            // Received bad acknowledgement is a known integrity failure, not a
            // blessed recovery path. It still does NOT prove storage rolled back.
            throw new MigrationError('artifact', 'ARTIFACT_INTEGRITY');
          }
          phase = 'complete';
          return Object.freeze({ ...receipt });
        },
        async abort() {
          if (phase !== 'open') {
            return;
          }

          phase = 'aborted';

          try {
            await pending.abort();
          } catch {
            /* Preserve primary failure; no retained-object deletion. */

          }
        },
      });
    },
    async openRecovery(recoveryRef, { signal } = {}) {
      try {
        const pins = frozenRecoveryRef(recoveryRef);
        requireThat(pins, 'ARTIFACT_INTEGRITY', 'artifact');
        signal?.throwIfAborted();
        // Metadata lookup receives only the snapshotted allocated ID. All intent
        // comparisons stay client-side, before requesting ANY plaintext stream.
        const receipt = await backend.recoverReference(
          { artifactId: pins.allocatedartifactId },
          { policy: boundPolicy, signal },
        );
        checkReceipt(receipt, boundPolicy);
        requireThat(receipt.artifactId === pins.allocatedartifactId
          && receipt.contentDigest === pins.expectedcontentDigest
          && receipt.byteLength === pins.expectedbyteLength, 'ARTIFACT_INTEGRITY', 'artifact');
        const artifactRef = Object.freeze({
          artifactId: receipt.artifactId,
          contentDigest: receipt.contentDigest,
          cipherDigest: receipt.cipherDigest,
        });
        // Backend must still authenticate the whole immutable object BEFORE return.
        const stream = await backend.openVerified(artifactRef, { policy: boundPolicy, signal });
        return Object.freeze({ artifactRef, stream: safeStream(stream, signal) });
      } catch {
        throw new MigrationError('artifact', 'ARTIFACT_INTEGRITY');
      }
    },
    async openVerified(receipt, { signal } = {}) {
      const keys = ['artifactId', 'contentDigest', 'cipherDigest'];

      requireThat((hasKeys(receipt, keys) || hasKeys(receipt, RECEIPT_KEYS))
        && isId(receipt.artifactId) && isDigest(receipt.contentDigest)
        && isDigest(receipt.cipherDigest), 'ARTIFACT_INTEGRITY', 'artifact');

      if (hasKeys(receipt, RECEIPT_KEYS)) {
        checkReceipt(receipt, boundPolicy);
      }

      const reference = Object.fromEntries(keys.map((k) => [k, receipt[k]]));

      try {
        signal?.throwIfAborted();
        // Must authenticate the ENTIRE object before exposing any plaintext.
        // Backend must not return an unauthenticated decrypt.update() stream.

        const stream = await backend.openVerified(reference, { policy: boundPolicy, signal });

        requireThat(
          stream && typeof stream[Symbol.asyncIterator] === 'function',
          'ARTIFACT_INTEGRITY',
          'artifact',
        );

        return safeStream(stream, signal);
      } catch {
        throw new MigrationError('artifact', 'ARTIFACT_INTEGRITY');
      }
    },
  });
}
