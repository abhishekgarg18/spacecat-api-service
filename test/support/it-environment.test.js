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
import { buildEnv } from '../it/env.js';

describe('Local IT environment isolation', () => {
  it('explicitly replaces live flag and Vault access inherited from a developer environment', () => {
    const env = buildEnv('synthetic-public-key');
    expect(env).to.have.own.property('LD_SDK_KEY', '');
    expect(env).to.have.own.property('VAULT_SECRETS_DISABLED', 'true');
    expect(env.AUTH_PUBLIC_KEY_B64).to.equal('synthetic-public-key');
    expect(env.AWS_ACCESS_KEY_ID).to.equal('minioadmin');
    expect(env.AWS_SECRET_ACCESS_KEY).to.equal('minioadmin');
    expect(env.AWS_SESSION_TOKEN).to.equal('');
    expect(new URL(env.POSTGREST_URL).hostname).to.equal('localhost');
    expect(new URL(env.AWS_ENDPOINT_URL_S3).hostname).to.equal('127.0.0.1');
  });
});
