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

// @ts-check

/**
 * Sentence embedder for ABV: text in, 384-dim vector out (not specific to any one kind of text).
 *
 * It does what the transformers "feature-extraction" pipeline does for the ABV MCP connector
 * (tokenize, cut to the model maximum, run the ONNX model, mean-pool over the attention mask,
 * L2-normalise), but with only two small dependencies: `@huggingface/tokenizers` and
 * `onnxruntime-web` on single-thread WASM. WASM gives the same numbers on every machine, which
 * is what the connector's golden-test embedder relies on too
 * (`mcpservers/adobe-brand-visibility/test/golden/harness/wasm-embedder.ts`).
 *
 * Files are read from the task root (`LAMBDA_TASK_ROOT`, else the working directory), never from
 * a path next to this module: the Lambda bundle does not keep source-relative paths (see the
 * "Lambda Bundle Constraints" section in CLAUDE.md).
 */

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { Tokenizer } from '@huggingface/tokenizers';
import * as ort from 'onnxruntime-web';

import {
  DIMENSIONS, MAX_TOKENS, MODEL_DIR, MODEL_FILES,
} from './model.js';

/** The onnxruntime-web WASM runtime: JS glue and binary. Shipped next to the bundle. */
export const ORT_WASM_DIR = 'node_modules/onnxruntime-web/dist';
export const ORT_WASM_MJS = 'ort-wasm-simd-threaded.mjs';
export const ORT_WASM_BINARY = 'ort-wasm-simd-threaded.wasm';

const [TOKENIZER_JSON, TOKENIZER_CONFIG_JSON, ONNX_MODEL] = MODEL_FILES.map((f) => f.path);

/**
 * The directory runtime files are resolved against.
 * @param {Record<string, string | undefined>} [env]
 * @returns {string}
 */
export function taskRoot(env = process.env) {
  return env.LAMBDA_TASK_ROOT || process.cwd();
}

/**
 * Cuts an encoding to at most `max` tokens, as the transformers tokenizer does with
 * `truncation: true`: every field is cut to the same length.
 * @param {{ ids: number[], attention_mask: number[], token_type_ids: number[] }} enc
 * @param {number} max
 */
export function truncate(enc, max) {
  if (enc.ids.length <= max) {
    return enc;
  }
  return {
    ids: enc.ids.slice(0, max),
    attention_mask: enc.attention_mask.slice(0, max),
    token_type_ids: enc.token_type_ids.slice(0, max),
  };
}

/**
 * Mean-pools token vectors over the attention mask and L2-normalises the result, in the same
 * arithmetic order as transformers' `mean_pooling(...).normalize(2, -1)` (transformers.js 4.3.1,
 * `src/utils/tensor.js`): the pooling sum in doubles, the sum of squares and every stored
 * result as float32. Matching this order bit for bit is what makes the vectors equal the
 * connector's golden vectors exactly.
 * @param {Float32Array} hidden token vectors, `tokens * dims` values, row-major
 * @param {number[]} mask attention mask, one entry per token
 * @param {number} dims
 * @returns {Float32Array}
 */
export function poolAndNormalize(hidden, mask, dims) {
  const pooled = new Float32Array(dims);
  for (let k = 0; k < dims; k += 1) {
    let sum = 0;
    let count = 0;
    for (let j = 0; j < mask.length; j += 1) {
      if (mask[j]) {
        count += 1;
        sum += hidden[j * dims + k];
      }
    }
    pooled[k] = count > 0 ? sum / count : 0;
  }
  // transformers accumulates the squares in a Float32Array, so every partial sum is a float32.
  let squares = 0;
  for (let k = 0; k < dims; k += 1) {
    squares = Math.fround(squares + pooled[k] ** 2);
  }
  const norm = Math.fround(squares ** 0.5);
  const out = new Float32Array(dims);
  for (let k = 0; k < dims; k += 1) {
    out[k] = norm > 0 ? pooled[k] / norm : 0;
  }
  return out;
}

/**
 * Cosine similarity of two vectors of the same length.
 * @param {ArrayLike<number>} a
 * @param {ArrayLike<number>} b
 * @returns {number}
 */
export function cosine(a, b) {
  if (a.length !== b.length) {
    throw new Error(`vector lengths differ: ${a.length} and ${b.length}`);
  }
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

/**
 * @typedef {object} Embedder
 * @property {(text: string) => Promise<Float32Array>} embed embeds one text
 */

/**
 * @typedef {object} EmbedderDeps
 * @property {(path: string) => Promise<Buffer>} [readFileFn]
 * @property {typeof ort} [runtime] the onnxruntime module
 * @property {typeof Tokenizer} [TokenizerClass]
 */

/**
 * Loads the tokenizer, the WASM runtime and the model, and returns an embedder.
 * Loading takes a few hundred milliseconds; call it once per process.
 * @param {{ root?: string } & EmbedderDeps} [options]
 * @returns {Promise<Embedder>}
 */
export async function createEmbedder(options = {}) {
  const {
    root = taskRoot(),
    readFileFn = readFile,
    runtime = ort,
    TokenizerClass = Tokenizer,
  } = options;
  const modelDir = resolve(root, MODEL_DIR);
  const wasmDir = resolve(root, ORT_WASM_DIR);

  const [tokenizerJson, tokenizerConfig, model, wasmBinary] = await Promise.all([
    readFileFn(resolve(modelDir, TOKENIZER_JSON)),
    readFileFn(resolve(modelDir, TOKENIZER_CONFIG_JSON)),
    readFileFn(resolve(modelDir, ONNX_MODEL)),
    readFileFn(resolve(wasmDir, ORT_WASM_BINARY)),
  ]);

  const tokenizer = new TokenizerClass(
    JSON.parse(tokenizerJson.toString('utf8')),
    JSON.parse(tokenizerConfig.toString('utf8')),
  );

  // One thread, no proxy worker, the binary handed over in memory and the glue loaded from the
  // task root: nothing is fetched and nothing depends on where the bundle put this module.
  runtime.env.wasm.numThreads = 1;
  runtime.env.wasm.proxy = false;
  runtime.env.wasm.wasmBinary = wasmBinary;
  runtime.env.wasm.wasmPaths = { mjs: pathToFileURL(resolve(wasmDir, ORT_WASM_MJS)).href };

  const session = await runtime.InferenceSession.create(model, { executionProviders: ['wasm'] });

  /** @param {number[]} values */
  const int64 = (values) => new runtime.Tensor(
    'int64',
    BigInt64Array.from(values, (v) => BigInt(v)),
    [1, values.length],
  );

  return {
    async embed(text) {
      const enc = truncate(
        /** @type {{ ids: number[], attention_mask: number[], token_type_ids: number[] }} */ (
          tokenizer.encode(text, { return_token_type_ids: true })
        ),
        MAX_TOKENS,
      );
      /** @type {Record<string, import('onnxruntime-web').Tensor>} */
      const inputs = {
        input_ids: int64(enc.ids),
        attention_mask: int64(enc.attention_mask),
        token_type_ids: int64(enc.token_type_ids),
      };
      /** @type {Record<string, import('onnxruntime-web').Tensor>} */
      const feeds = {};
      for (const name of session.inputNames) {
        if (!inputs[name]) {
          throw new Error(`model expects an unknown input: ${name}`);
        }
        feeds[name] = inputs[name];
      }
      const output = await session.run(feeds);
      const hidden = output.last_hidden_state;
      if (!hidden || hidden.dims[2] !== DIMENSIONS) {
        throw new Error(`model output has unexpected shape ${JSON.stringify(hidden?.dims)}`);
      }
      const { data } = /** @type {{ data: Float32Array }} */ (hidden);
      return poolAndNormalize(data, enc.attention_mask, DIMENSIONS);
    },
  };
}
