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

import { expect } from 'chai';
import { execFile } from 'node:child_process';
import {
  copyFile, mkdir, mkdtemp, readFile, readdir, rm,
} from 'node:fs/promises';
import os from 'node:os';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import esmock from 'esmock';
import { graphRegistrations, parsePssBytes } from '../fixtures/esmock-memory-hooks.mjs';

describe('esmock diagnostic graph registrations', () => {
  let actualRegistrations;

  before(async () => {
    const previous = new Set(Object.keys(globalThis.mockKeys || {}));
    for (let index = 0; index < 2; index += 1) {
      // Tiny test-only graph: verify the pinned esmock boundary, not a real service.
      // eslint-disable-next-line no-await-in-loop
      const create = await esmock('../fixtures/mocking-example/controller.js', {
        '../fixtures/mocking-example/client.js': {
          default: async () => ({ id: 'intercepted' }),
        },
      });
      // eslint-disable-next-line no-await-in-loop
      expect((await create({ organizationId: 'org' }).getItem('item')).id)
        .to.equal('intercepted');
    }
    actualRegistrations = graphRegistrations(globalThis.mockKeys, previous);
  });

  it('observes exactly two real esmock graph registrations at the intercepted boundary', () => {
    expect(actualRegistrations).to.deep.equal({ 'test/fixtures/mocking-example/controller.js': 2 });
  });

  it('counts fresh graphs per target without counting a previous registration', () => {
    const target = pathToFileURL(path.resolve('src/controllers/sites.js')).href;
    const keys = {
      1: `${target}?key=1&strict=undefined?esmkgdefs=0`,
      2: `${target}?key=2&strict=undefined?esmkgdefs=0`,
      3: `${target}?key=3&strict=undefined?esmkgdefs=0`,
    };
    expect(graphRegistrations(keys, new Set(['1'])))
      .to.deep.equal({ 'src/controllers/sites.js': 2 });
  });

  it('returns an empty result without new graph registrations', () => {
    expect(graphRegistrations({})).to.deep.equal({});
    expect(graphRegistrations({ 1: 'file:///test.js?key=1' }, new Set(['1'])))
      .to.deep.equal({});
  });

  it('decodes Linux Pss in bytes without substituting RSS or component fields', () => {
    const rollup = 'Rss: 4096 kB\nPss: 2048 kB\nPss_Anon: 512 kB\nSwapPss: 64 kB\n';
    expect(parsePssBytes(rollup)).to.equal(2048 * 1024);
  });

  it('reports absent PSS as unavailable rather than a zero memory measurement', () => {
    expect(parsePssBytes('Rss: 4096 kB\nPss_Anon: 512 kB\n')).to.equal(null);
    expect(parsePssBytes('Pss: 0 kB\n')).to.equal(0);
  });

  async function runProbe(copyHook = false) {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'esmock-profile-'));
    try {
      const probe = new URL('../fixtures/esmock-memory-profile-probe.mjs', import.meta.url);
      const args = [fileURLToPath(probe)];
      if (copyHook) {
        const copiedHook = path.join(directory, 'test', 'copied é hook.mjs');
        await mkdir(path.dirname(copiedHook));
        await copyFile(new URL('../fixtures/esmock-memory-hooks.mjs', import.meta.url), copiedHook);
        args.push(copiedHook);
      }
      const records = path.join(directory, 'records');
      await promisify(execFile)(process.execPath, args, {
        env: { ...process.env, ESMOCK_MEMORY_PROFILE_DIR: records },
        timeout: 8000,
        killSignal: 'SIGKILL',
      });
      const [file] = await readdir(records);
      return JSON.parse((await readFile(path.join(records, file), 'utf8')).trim());
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  [false, true].forEach((copyHook) => {
    it(`attributes real registrations to the caller with copied hook=${copyHook}`, async () => {
      const record = await runProbe(copyHook);
      expect(record.newGraphs).to.equal(1);
      const sites = Object.entries(record.callsites);
      expect(sites).to.have.lengthOf(1);
      expect(sites[0][0]).to.include('esmock-memory-profile-probe.mjs');
      expect(sites[0][0]).not.to.include('esmock-memory-hooks.mjs');
      expect(sites[0][1]).to.equal(1);
      if (record.pssBytes === null) {
        expect(record.pssUnavailableReason).to.be.a('string');
      } else {
        expect(record.pssBytes).to.be.greaterThan(0);
      }
    });
  });
});
