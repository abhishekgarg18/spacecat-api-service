#!/usr/bin/env node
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
 * Downloads the ABV text embedder model files (pinned Hugging Face revision) into
 * `static/abv-text-embedder/model/` and checks every sha256. Files that are already there
 * with the right hash are kept. Exits non-zero on any download or hash failure, and never
 * leaves a partly written or unverified file behind.
 *
 * The GitHub-hosted runners cannot reach huggingface.co, so CI reads the same files from an S3
 * mirror instead: set ABV_EMBEDDER_MODEL_MIRROR=s3://<bucket>/<prefix>. Files are read from
 * `<prefix>/<model id>/<revision>/<path>` with the caller's AWS credentials. The sha256 checks
 * are the same, so a mirror cannot change what is shipped.
 *
 * Usage: node scripts/fetch-abv-text-embedder-model.mjs
 */

/* eslint-disable no-console */

import { createHash } from 'node:crypto';
import {
  mkdir, readFile, rename, rm, writeFile,
} from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';

import {
  MODEL_DIR, MODEL_FILES, MODEL_ID, MODEL_REVISION, modelFileUrl,
} from '../src/abv-text-embedder/model.js';

const MIRROR = process.env.ABV_EMBEDDER_MODEL_MIRROR;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function existingHash(path) {
  try {
    return sha256(await readFile(path));
  } catch {
    return null;
  }
}

async function fromHuggingFace(path) {
  const url = modelFileUrl(path);
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`${path}: HTTP ${res.status} from ${url}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function fromMirror(path) {
  const match = /^s3:\/\/([^/]+)\/?(.*)$/.exec(MIRROR);
  if (!match) {
    throw new Error(`ABV_EMBEDDER_MODEL_MIRROR must look like s3://bucket/prefix, got ${MIRROR}`);
  }
  const [, Bucket, prefix] = match;
  const Key = [prefix.replace(/\/$/, ''), MODEL_ID, MODEL_REVISION, path].filter(Boolean).join('/');
  const s3 = new S3Client({ region: process.env.AWS_REGION || 'us-east-1' });
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket, Key }));
    return Buffer.from(await res.Body.transformToByteArray());
  } finally {
    s3.destroy();
  }
}

/**
 * Makes sure one model file is in `dir` with the pinned hash. Reuses a file that already
 * matches, rejects a download whose hash differs (nothing is written), and publishes a new file
 * through a `.partial` rename so a failure never leaves a half-written file.
 *
 * @param {{ path: string, sha256: string }} file
 * @param {{ dir?: string, download?: (path: string) => Promise<Buffer> }} [options]
 */
export async function fetchFile({ path, sha256: expected }, {
  dir = resolve(process.cwd(), MODEL_DIR),
  download = (p) => (MIRROR ? fromMirror(p) : fromHuggingFace(p)),
} = {}) {
  const target = resolve(dir, path);
  if (await existingHash(target) === expected) {
    console.log(`ok       ${path}`);
    return;
  }
  const body = await download(path);
  const actual = sha256(body);
  if (actual !== expected) {
    throw new Error(`${path}: sha256 ${actual}, expected ${expected}`);
  }
  await mkdir(dirname(target), { recursive: true });
  const partial = `${target}.partial`;
  await writeFile(partial, body);
  await rename(partial, target);
  console.log(`fetched  ${path} (${body.length} bytes)`);
}

/** Removes leftover `.partial` files of a failed run. */
export async function removePartials(files, dir = resolve(process.cwd(), MODEL_DIR)) {
  await Promise.all(files.map((f) => rm(resolve(dir, `${f.path}.partial`), { force: true })));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    for (const file of MODEL_FILES) {
      // eslint-disable-next-line no-await-in-loop -- a few files, clearer output in order
      await fetchFile(file);
    }
  } catch (e) {
    await removePartials(MODEL_FILES);
    const cause = e.cause ? ` (cause: ${e.cause.code || e.cause.message || e.cause})` : '';
    console.error(`fetch-abv-text-embedder-model: ${e.message}${cause}`);
    process.exit(1);
  }
}
