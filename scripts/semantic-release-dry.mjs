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
/* eslint-disable no-console */

import { spawnSync } from 'node:child_process';

const {
  CI_BRANCH: branch,
  GITHUB_API_URL: apiUrl = 'https://api.github.com',
  GITHUB_REPOSITORY: repository,
  GITHUB_TOKEN: token,
} = process.env;

if (!branch || !repository || !token) {
  throw new Error('CI_BRANCH, GITHUB_REPOSITORY, and GITHUB_TOKEN are required');
}

const branchUrl = new URL(
  `repos/${repository}/branches/${encodeURIComponent(branch)}`,
  `${apiUrl.replace(/\/$/, '')}/`,
);
const response = await fetch(branchUrl, {
  headers: {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  },
});

if (response.status === 404) {
  console.log(`Branch ${branch} no longer exists; skipping semantic-release dry run`);
  process.exit(0);
}
if (!response.ok) {
  throw new Error(`Failed to verify release branch: GitHub returned HTTP ${response.status}`);
}

const release = spawnSync(
  'semantic-release',
  ['--dry-run', '--no-ci', '--branches', branch],
  { env: process.env, stdio: 'inherit' },
);
if (release.error) {
  throw release.error;
}
process.exit(release.status ?? 1);
