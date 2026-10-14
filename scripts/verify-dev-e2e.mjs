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

import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const healthUrl = 'https://spacecat.experiencecloud.live/api/ci/_status_check/healthcheck.json';

async function readDevVersion() {
  const response = await fetch(healthUrl, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) {
    throw new Error(`DEV healthcheck failed (${response.status})`);
  }
  const { status, version } = await response.json();
  if (status !== 'OK' || typeof version !== 'string'
    || version !== version.trim() || !/^0\.0\.0\+latest[0-9]+$/.test(version)) {
    throw new Error('DEV healthcheck has no valid CI build identity');
  }
  return version;
}

export async function verifyDevRevision({ repository, expectedSha, token }) {
  if (!repository || !expectedSha || !token) {
    throw new Error('DEV revision verification requires repository, checkout SHA and Actions read token');
  }
  const version = await readDevVersion();
  const build = version.slice('0.0.0+latest'.length);
  const response = await fetch(
    `https://api.github.com/repos/${repository}/actions/runs/${build}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(15000),
    },
  );
  if (!response.ok) {
    throw new Error(`DEV deployment run lookup failed (${response.status})`);
  }
  const run = await response.json();
  if (String(run.id) !== build || run.head_sha !== expectedSha || run.conclusion !== 'success'
    || run.path !== '.github/workflows/ci.yaml' || run.event !== 'push') {
    throw new Error(`DEV build ${build} is not a successful CI run for checkout ${expectedSha}`);
  }
  return { version, build, sha: run.head_sha };
}

export async function verifyDevUnchanged(expectedVersion) {
  if (!expectedVersion) {
    throw new Error('DEV stability verification requires the previously verified version');
  }
  const version = await readDevVersion();
  if (version !== expectedVersion) {
    throw new Error(`DEV changed during e2e: expected ${expectedVersion}, received ${version}`);
  }
  return version;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv[2] === 'before') {
      const verified = await verifyDevRevision({
        repository: process.env.GITHUB_REPOSITORY,
        expectedSha: process.env.GITHUB_SHA,
        token: process.env.GH_TOKEN,
      });
      if (!process.env.GITHUB_ENV) {
        throw new Error('DEV revision verification requires GITHUB_ENV for its stability receipt');
      }
      appendFileSync(process.env.GITHUB_ENV, `E2E_VERIFIED_DEV_VERSION=${verified.version}\n`);
      process.stdout.write(`Verified DEV revision: ${JSON.stringify(verified)}\n`);
    } else if (process.argv[2] === 'after') {
      const version = await verifyDevUnchanged(
        process.env.E2E_VERIFIED_DEV_VERSION,
      );
      process.stdout.write(`Verified unchanged DEV version: ${version}\n`);
    } else {
      throw new Error('Use verify-dev-e2e.mjs before or after');
    }
  } catch (error) {
    const cause = error.cause?.code ? ` (${error.cause.code})` : '';
    process.stderr.write(`DEV verification failed: ${error.message}${cause}\n`);
    process.exitCode = 1;
  }
}
