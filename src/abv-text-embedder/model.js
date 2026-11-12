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
 * The embedding model of the ABV text embedder, pinned.
 *
 * It is the model the ABV MCP connector embeds its Adobe recipes with
 * (aem-content-connectivity-services,
 * `mcpservers/adobe-brand-visibility/src/code-mode/embedder.ts`:
 * `Xenova/all-MiniLM-L6-v2`, dtype `q8`), so customer and Adobe recipe vectors share one space.
 * The ONNX file hash equals the `modelSha256` the connector records in its golden fixtures.
 *
 * The files are not committed: `scripts/fetch-abv-text-embedder-model.mjs` downloads them from
 * the pinned Hugging Face revision and checks every hash. Changing any value here changes the
 * vectors, so it must come with a new `MODEL_TAG` and a re-embed (design doc, section 3.3).
 */

export const MODEL_ID = 'Xenova/all-MiniLM-L6-v2';
export const MODEL_DTYPE = 'q8';
export const MODEL_REVISION = '751bff37182d3f1213fa05d7196b954e230abad9';

/** Identifies the vector space. Part of the recipe index `pipeline_version`. */
export const MODEL_TAG = `${MODEL_ID}@${MODEL_DTYPE}`;

export const DIMENSIONS = 384;

/** `model_max_length` of the tokenizer: longer inputs are cut, as transformers does. */
export const MAX_TOKENS = 512;

/** Where the model files live, relative to the working directory (`/var/task` in Lambda). */
export const MODEL_DIR = 'static/abv-text-embedder/model';

/** Files of the pinned revision, with their sha256. */
export const MODEL_FILES = Object.freeze([
  {
    path: 'tokenizer.json',
    sha256: 'da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0',
  },
  {
    path: 'tokenizer_config.json',
    sha256: '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3',
  },
  {
    path: 'onnx/model_quantized.onnx',
    sha256: 'afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1',
  },
]);

/**
 * Download URL of one model file at the pinned revision.
 * @param {string} path a path from {@link MODEL_FILES}
 * @returns {string}
 */
export const modelFileUrl = (path) => `https://huggingface.co/${MODEL_ID}/resolve/${MODEL_REVISION}/${path}`;
