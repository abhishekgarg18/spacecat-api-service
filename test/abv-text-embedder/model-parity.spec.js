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
 * Runs the real model (not part of `npm test`, which has no model files and no network).
 * Run with `npm run test:embedder-model`: it fetches the pinned model, then checks that the
 * embedder reproduces the ABV MCP connector's golden vectors bit for bit.
 */

import { expect } from 'chai';

import { cosine, createEmbedder } from '../../src/abv-text-embedder/embedder.js';
import { decodeVector } from '../../src/abv-text-embedder/index.js';
import { MODEL_TAG } from '../../src/abv-text-embedder/model.js';
import { SELF_TEST_TEXT, SELF_TEST_VECTOR_B64 } from '../../src/abv-text-embedder/self-test.js';
import { REFERENCE_MODEL, REFERENCE_VECTORS } from '../fixtures/abv-text-embedder/reference-vectors.js';

const toBase64 = (vector) => {
  const bytes = Buffer.alloc(vector.length * 4);
  vector.forEach((v, i) => bytes.writeFloatLE(v, i * 4));
  return bytes.toString('base64');
};

describe('abv-text-embedder with the real model', () => {
  let embedder;

  before(async () => {
    embedder = await createEmbedder();
  });

  it('uses the model the reference vectors were made with', () => {
    expect(MODEL_TAG).to.equal(REFERENCE_MODEL);
  });

  it('reproduces the self-test reference exactly', async () => {
    const vector = await embedder.embed(SELF_TEST_TEXT);
    expect(toBase64(vector)).to.equal(SELF_TEST_VECTOR_B64);
  });

  it(`reproduces all ${REFERENCE_VECTORS.length} connector reference vectors bit for bit`, async () => {
    const mismatches = [];
    for (const { text, b64 } of REFERENCE_VECTORS) {
      // eslint-disable-next-line no-await-in-loop -- one WASM thread
      const vector = await embedder.embed(text);
      if (toBase64(vector) !== b64) {
        mismatches.push({ text, cosine: cosine(vector, decodeVector(b64)) });
      }
    }
    expect(mismatches).to.deep.equal([]);
  });

  it('embeds a text longer than the model maximum', async () => {
    const vector = await embedder.embed('brand visibility '.repeat(400));
    expect(vector.length).to.equal(384);
    const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
    expect(norm).to.be.closeTo(1, 1e-6);
    // the part beyond the model maximum must not change the vector
    const cut = await embedder.embed(`${'brand visibility '.repeat(400)}extra words after the limit`);
    expect(Array.from(cut)).to.deep.equal(Array.from(vector));
  });
});
