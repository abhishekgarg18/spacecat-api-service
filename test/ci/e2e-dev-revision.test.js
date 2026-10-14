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
import {
  existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'chai';
import sinon from 'sinon';
import { verifyDevRevision, verifyDevUnchanged } from '../../scripts/verify-dev-e2e.mjs';

describe('Live DEV deployed-revision gate', () => {
  const sha = '1111111111111111111111111111111111111111';
  const version = '0.0.0+latest12345';
  const options = {
    repository: 'Adobe-AEM-Sites/spacecat-api-service',
    expectedSha: sha,
    token: 'fixture-read-token',
  };
  let sandbox;
  let fetchStub;
  let run;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    run = {
      id: 12345,
      head_sha: sha,
      conclusion: 'success',
      path: '.github/workflows/ci.yaml',
      event: 'push',
    };
    fetchStub = sandbox.stub(globalThis, 'fetch');
    fetchStub.onFirstCall().resolves(new Response(JSON.stringify({ status: 'OK', version })));
    fetchStub.onSecondCall().callsFake(async () => new Response(JSON.stringify(run)));
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('binds the public DEV build to actual successful checkout-head push CI', async () => {
    expect(await verifyDevRevision(options)).to.deep.equal({ version, build: '12345', sha });
    expect(fetchStub.firstCall.args[0])
      .to.equal('https://spacecat.experiencecloud.live/api/ci/_status_check/healthcheck.json');
    expect(fetchStub.secondCall.args[0])
      .to.equal('https://api.github.com/repos/Adobe-AEM-Sites/spacecat-api-service/actions/runs/12345');
  });

  [
    ['another branch head', { head_sha: '2222222222222222222222222222222222222222' }],
    ['skipped-duplicate PR workflow', { event: 'pull_request' }],
    ['another successful workflow', { path: '.github/workflows/e2e-tests.yaml' }],
    ['unfinished CI', { conclusion: null }],
    ['failed CI', { conclusion: 'failure' }],
    ['mismatched build number', { id: 12346 }],
  ].forEach(([name, change]) => {
    it(`rejects ${name} as deployed checkout proof`, async () => {
      Object.assign(run, change);
      await expect(verifyDevRevision(options)).to.be.rejectedWith('not a successful CI run');
    });
  });

  it('surfaces a failed DEV healthcheck without looking up a GitHub run', async () => {
    fetchStub.onFirstCall().resolves(new Response('{}', { status: 503 }));
    await expect(verifyDevRevision(options)).to.be.rejectedWith('DEV healthcheck failed (503)');
    expect(fetchStub.callCount).to.equal(1);
  });

  [
    { status: 'ERROR', version },
    { status: 'OK' },
    { status: 'OK', version: '0.0.0+latest12345\nUNTRUSTED=value' },
    { status: 'OK', version: '0.0.0+latest12345\n' },
  ].forEach((health) => {
    it(`rejects invalid health identity ${JSON.stringify(health)}`, async () => {
      fetchStub.onFirstCall().resolves(new Response(JSON.stringify(health)));
      await expect(verifyDevRevision(options)).to.be.rejectedWith('no valid CI build identity');
      expect(fetchStub.callCount).to.equal(1);
    });
  });

  it('surfaces denied Actions-read access instead of assuming the deployment matches', async () => {
    fetchStub.onSecondCall().resolves(new Response('{}', { status: 403 }));
    await expect(verifyDevRevision(options)).to.be.rejectedWith('run lookup failed (403)');
  });

  ['repository', 'expectedSha', 'token'].forEach((key) => {
    it(`requires ${key} before making any request`, async () => {
      await expect(verifyDevRevision({ ...options, [key]: '' })).to.be.rejectedWith('Actions read token');
      expect(fetchStub.called).to.equal(false);
    });
  });

  it('confirms the verified version stayed unchanged after the suite', async () => {
    expect(await verifyDevUnchanged(version)).to.equal(version);
    expect(fetchStub.callCount).to.equal(1);
  });

  it('fails if another deployment replaced DEV during the suite', async () => {
    await expect(verifyDevUnchanged('0.0.0+latest99999')).to.be.rejectedWith('DEV changed during e2e');
  });

  it('requires a prior receipt before checking post-test stability', async () => {
    await expect(verifyDevUnchanged()).to.be.rejectedWith('previously verified version');
    expect(fetchStub.called).to.equal(false);
  });

  describe('CLI workflow seam', () => {
    let directory;
    let envFile;

    beforeEach(() => {
      directory = mkdtempSync(join(tmpdir(), 'spacecat-dev-revision-'));
      envFile = join(directory, 'github-env');
    });

    afterEach(() => {
      if (existsSync(envFile)) {
        unlinkSync(envFile);
      }
      rmdirSync(directory);
    });

    function invokeCli(mode, overrides = {}) {
      const script = `
        globalThis.fetch = async (url) => new Response(JSON.stringify(
          url.includes('healthcheck.json')
            ? {status: 'OK', version: '${version}'}
            : ${JSON.stringify(run)}
        ));
      `;
      return spawnSync(process.execPath, [
        '--import', `data:text/javascript,${encodeURIComponent(script)}`,
        fileURLToPath(new URL('../../scripts/verify-dev-e2e.mjs', import.meta.url)), mode,
      ], {
        encoding: 'utf8',
        timeout: 10000,
        env: {
          ...process.env,
          GITHUB_ENV: envFile,
          GITHUB_REPOSITORY: options.repository,
          GITHUB_SHA: sha,
          GH_TOKEN: 'fixture-read-token',
          E2E_VERIFIED_DEV_VERSION: version,
          ...overrides,
        },
      });
    }

    it('writes only a validated receipt before the suite', () => {
      const result = invokeCli('before');
      expect(result.error).to.equal(undefined);
      expect(result.status, result.stderr).to.equal(0);
      expect(readFileSync(envFile, 'utf8')).to.equal(`E2E_VERIFIED_DEV_VERSION=${version}\n`);
      expect(result.stdout).not.to.include('fixture-read-token');
    });

    it('fails before mutations with no receipt for another checkout', () => {
      const result = invokeCli('before', { GITHUB_SHA: '2222222222222222222222222222222222222222' });
      expect(result.status).to.equal(1);
      expect(result.stderr).to.include('not a successful CI run');
      expect(result.stderr).not.to.include('fixture-read-token');
      expect(existsSync(envFile)).to.equal(false);
    });

    it('confirms stability after the suite without writing another receipt', () => {
      const result = invokeCli('after');
      expect(result.status, result.stderr).to.equal(0);
      expect(result.stdout).to.include(`Verified unchanged DEV version: ${version}`);
      expect(existsSync(envFile)).to.equal(false);
    });

    it('makes post-suite deployment drift a nonzero workflow result', () => {
      const result = invokeCli('after', { E2E_VERIFIED_DEV_VERSION: '0.0.0+latest99999' });
      expect(result.status).to.equal(1);
      expect(result.stderr).to.include('DEV changed during e2e');
    });

    it('rejects unsupported modes instead of reporting a successful check', () => {
      const result = invokeCli('invalid');
      expect(result.status).to.equal(1);
      expect(result.stderr).to.include('before or after');
      expect(existsSync(envFile)).to.equal(false);
    });

    it('fails when the workflow receipt cannot be configured', () => {
      const result = invokeCli('before', { GITHUB_ENV: '' });
      expect(result.status).to.equal(1);
      expect(result.stderr).to.include('requires GITHUB_ENV');
      expect(existsSync(envFile)).to.equal(false);
    });
  });
});
