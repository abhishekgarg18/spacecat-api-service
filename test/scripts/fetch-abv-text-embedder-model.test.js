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

/* eslint-env mocha */

import { createHash } from 'node:crypto';
import {
  mkdtemp, readFile, readdir, rm, writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect } from 'chai';
import sinon from 'sinon';

import { fetchFile, removePartials } from '../../scripts/fetch-abv-text-embedder-model.mjs';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

describe('scripts/fetch-abv-text-embedder-model', () => {
  let sandbox;
  let dir;
  const good = Buffer.from('verified model bytes');
  const file = { path: 'tokenizer.json', sha256: sha256(good) };

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    sandbox.stub(console, 'log');
    dir = await mkdtemp(join(tmpdir(), 'abv-embedder-fetch-'));
  });

  afterEach(async () => {
    sandbox.restore();
    await rm(dir, { recursive: true, force: true });
  });

  it('downloads a file, verifies its hash and publishes it without a partial file', async () => {
    const download = sandbox.stub().resolves(good);
    await fetchFile(file, { dir, download });

    expect(download.calledOnceWithExactly('tokenizer.json')).to.equal(true);
    expect(await readFile(join(dir, 'tokenizer.json'))).to.deep.equal(good);
    expect(await readdir(dir)).to.deep.equal(['tokenizer.json']);
  });

  it('keeps a file that already has the right hash and does not download', async () => {
    await writeFile(join(dir, 'tokenizer.json'), good);
    const download = sandbox.stub().rejects(new Error('must not be called'));
    await fetchFile(file, { dir, download });

    expect(download.called).to.equal(false);
  });

  it('replaces a cached file whose hash is wrong', async () => {
    await writeFile(join(dir, 'tokenizer.json'), 'corrupt');
    await fetchFile(file, { dir, download: sandbox.stub().resolves(good) });

    expect(await readFile(join(dir, 'tokenizer.json'))).to.deep.equal(good);
  });

  it('rejects a download with the wrong hash and writes nothing', async () => {
    const download = sandbox.stub().resolves(Buffer.from('tampered'));
    let error;
    try {
      await fetchFile(file, { dir, download });
    } catch (e) {
      error = e;
    }

    expect(error.message).to.match(/^tokenizer\.json: sha256 [0-9a-f]{64}, expected [0-9a-f]{64}$/);
    expect(await readdir(dir)).to.deep.equal([]);
  });

  it('leaves a verified cached file in place when a later download fails', async () => {
    await writeFile(join(dir, 'tokenizer.json'), good);
    const other = { path: 'other.json', sha256: sha256(Buffer.from('x')) };
    await fetchFile(file, { dir, download: sandbox.stub().rejects(new Error('no')) });
    let error;
    try {
      await fetchFile(other, { dir, download: sandbox.stub().rejects(new Error('HTTP 503')) });
    } catch (e) {
      error = e;
    }

    expect(error.message).to.equal('HTTP 503');
    expect(await readFile(join(dir, 'tokenizer.json'))).to.deep.equal(good);
  });

  it('removes leftover partial files', async () => {
    await writeFile(join(dir, 'tokenizer.json.partial'), 'half');
    await removePartials([file, { path: 'missing.json' }], dir);

    expect(await readdir(dir)).to.deep.equal([]);
  });
});
