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

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'chai';

const OPS_PATH = fileURLToPath(new URL('../../scripts/serenity-job-runner-ops.mjs', import.meta.url));
const RECLASSIFY_PATH = fileURLToPath(
  new URL('../../scripts/serenity-intent-reclassify.mjs', import.meta.url),
);
const JOB_ID = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f';
const IMS_SECRET = 'SYNTHETIC_IMS_SECRET_91c2';

// Fails loudly in the child on any network, DNS or subprocess (credential command) use.
const TRAP = `data:text/javascript,${encodeURIComponent(`
import childProcess from 'node:child_process';
import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';
import { syncBuiltinESMExports } from 'node:module';
const trap = (name) => () => {
  process.stderr.write('TRAPPED:' + name + '\\n');
  throw new Error('blocked ' + name);
};
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  childProcess[name] = trap('child_process.' + name);
}
net.connect = trap('net.connect');
net.createConnection = trap('net.createConnection');
tls.connect = trap('tls.connect');
dns.lookup = trap('dns.lookup');
globalThis.fetch = trap('fetch');
syncBuiltinESMExports();
`)}`;

describe('scripts/serenity-job-runner-ops.mjs dispatch', function () {
  this.timeout(30_000);

  let home;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'serenity-ops-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  function runNode(script, args, env = {}) {
    return spawnSync(process.execPath, ['--import', TRAP, script, ...args], {
      encoding: 'utf8',
      env: { PATH: '', HOME: home, ...env },
    });
  }

  describe('reclassify', () => {
    it('delegates help to the consumer-owned reclassification command', () => {
      const delegated = runNode(OPS_PATH, ['reclassify', '--help'], { SEMRUSH_IMS_TOKEN: IMS_SECRET });
      const direct = runNode(RECLASSIFY_PATH, ['--help']);
      expect(delegated.status, delegated.stderr).to.equal(0);
      expect(delegated.stderr).to.not.include('TRAPPED');
      expect(delegated.stderr).to.not.include('not implemented');
      expect(delegated.stdout).to.include('serenity-intent-reclassify');
      expect(direct.status, direct.stderr).to.equal(0);
      expect(delegated.stdout).to.equal(direct.stdout);
      expect(`${delegated.stdout}${delegated.stderr}`).to.not.include(IMS_SECRET);
    });

    it('passes arguments through, so an incomplete invocation is the new command usage error', () => {
      const result = runNode(OPS_PATH, ['reclassify', 'dry-run', '--env', 'dev']);
      expect(result.status).to.equal(2);
      expect(result.stderr).to.include('--brand-id');
      expect(result.stderr).to.not.include('TRAPPED');
      expect(result.stderr).to.not.include('not implemented');
    });

    it('treats a bare reclassify as the new command usage error', () => {
      const result = runNode(OPS_PATH, ['reclassify']);
      expect(result.status).to.equal(2);
      expect(result.stderr).to.include('serenity-intent-reclassify');
      expect(result.stderr).to.not.include('TRAPPED');
    });
  });

  describe('recover and unknown commands are unchanged', () => {
    it('keeps the recover usage error without job ids', () => {
      const result = runNode(OPS_PATH, ['recover']);
      expect(result.status).to.equal(2);
      expect(result.stdout).to.equal('');
      expect(result.stderr).to.equal('Usage: recover <jobId...>\n');
    });

    it('keeps recover refusing to run without IMS_TOKEN, before any network call', () => {
      const result = runNode(OPS_PATH, ['recover', JOB_ID]);
      expect(result.status).to.equal(2);
      expect(result.stderr).to.include('Missing required env IMS_TOKEN');
      expect(result.stderr).to.not.include('TRAPPED');
    });

    it('keeps the unknown-subcommand usage error', () => {
      const result = runNode(OPS_PATH, ['bogus']);
      expect(result.status).to.equal(2);
      expect(result.stderr).to.equal(
        'Usage: node scripts/serenity-job-runner-ops.mjs <recover|reclassify> [args...]\n',
      );
    });
  });
});
