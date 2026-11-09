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
import { spawnSync } from 'node:child_process';
import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';
import nock from 'nock';
import { createWriterDataAccess } from '../../src/support/data-access.js';
// Deliberate harness seam: reuse synthetic credentials only behind intercepted writer traffic.
// Clean child imports below check ownership without starting containers or exporting credentials.
import { buildEnv } from '../it/env.js';

use(sinonChai);
use(chaiAsPromised);

describe('ordinary IT writer context', () => {
  it('uses the actual synthetic harness environment for a writer request', async () => {
    const env = buildEnv('unit-only-public-key');
    const { services: { postgrestClient } } = createWriterDataAccess({ env });
    const scope = nock(env.POSTGREST_URL, {
      reqheaders: { authorization: `Bearer ${env.POSTGREST_API_KEY}` },
    }).get('/brands').query({ select: 'id', limit: '1' }).reply(200, []);
    try {
      const { data, error } = await postgrestClient.from('brands').select('id').limit(1);
      expect(error).to.equal(null);
      expect(data).to.deep.equal([]);
      scope.done();
    } finally {
      nock.cleanAll();
    }
  });
});

describe('ordinary IT container ownership', () => {
  const importSetup = (prefix, project) => spawnSync(process.execPath, [
    '--input-type=module', '-e',
    'const { POSTGRES_CONTAINER } = await import(process.argv[1]); console.log(POSTGRES_CONTAINER);',
    new URL('../it/postgres/setup.js', import.meta.url).href,
  ], {
    env: { ...process.env, IT_CONTAINER_PREFIX: prefix, COMPOSE_PROJECT_NAME: project },
    encoding: 'utf8',
    timeout: 10000,
  });

  [
    { label: 'an omitted project', prefix: 'owned-it', project: undefined },
    { label: 'a different project', prefix: 'owned-it', project: 'shared-it' },
    { label: 'an unsafe prefix', prefix: 'owned-it;false', project: 'owned-it;false' },
  ].forEach(({ label, prefix, project }) => {
    it(`refuses ${label} before the container lifecycle`, () => {
      const result = importSetup(prefix, project);
      expect(result.error).to.equal(undefined);
      expect(result.status).to.equal(1);
      expect(result.stderr).to.include(
        'IT_CONTAINER_PREFIX must be a safe Compose name matching COMPOSE_PROJECT_NAME',
      );
    });
  });

  it('accepts a safe prefix matching the project before the container lifecycle', () => {
    const result = importSetup('owned-it', 'owned-it');
    expect(result.error).to.equal(undefined);
    expect(result.status).to.equal(0);
    expect(result.stdout.trim()).to.equal('owned-it-db');
  });
});

describe('dataAccess middleware', () => {
  let mockFn;
  let request;
  let innerMiddleware;
  let dataAccessV3;
  let dataAccess;

  beforeEach(async () => {
    mockFn = sinon.stub().resolves('handler-result');
    request = { some: 'request' };
    // dataAccessV3(fn) returns a middleware (request, context) => ...
    innerMiddleware = sinon.stub().resolves('v3-result');
    dataAccessV3 = sinon.stub().returns(innerMiddleware);

    dataAccess = await esmock('../../src/support/data-access.js', {
      '@adobe-aem-sites/spacecat-shared-data-access': { default: dataAccessV3 },
    });
  });

  describe('competitor recovery primary client', () => {
    let createDataAccess;
    let createWriterPostgrestClient;
    const client = {};

    beforeEach(async () => {
      createDataAccess = sinon.stub().returns({ services: { postgrestClient: client } });
      ({ createWriterPostgrestClient } = await esmock('../../src/support/data-access.js', {
        '@adobe-aem-sites/spacecat-shared-data-access': { createDataAccess },
      }));
    });

    afterEach(() => sinon.restore());

    ['dev', 'stage', 'prod', undefined, 'unknown'].forEach((environment) => {
      ['localhost', '127.0.0.1', '[::1]'].forEach((host) => {
        it(`refuses loopback ${host} in ${environment}`, () => {
          expect(() => createWriterPostgrestClient({
            env: { AWS_ENV: environment, POSTGREST_URL: `http://${host}:3100` },
          })).to.throw('Writer-consistent PostgREST routing is unsupported');
          expect(createDataAccess).not.to.have.been.called;
        });
      });
    });

    it('refuses loopback routing when the environment is unclassified', () => {
      expect(() => createWriterPostgrestClient({
        env: { POSTGREST_URL: 'http://localhost:3100' },
      })).to.throw('Writer-consistent PostgREST routing is unsupported');
      expect(createDataAccess).not.to.have.been.called;
    });

    ['not a URL with secret', 'http://localhost:3100', 'http://data-svc.internal/private?key=secret'].forEach((url) => {
      it(`sanitizes and types unsupported production routing ${url}`, () => {
        let error;
        try {
          createWriterPostgrestClient({ env: { AWS_ENV: 'prod', POSTGREST_URL: url } });
        } catch (failure) {
          error = failure;
        }
        expect(error).to.include({
          status: 503, code: 'shared_site_admission_unavailable', retryable: false,
        });
        expect(error.message).not.to.include('secret');
        expect(createDataAccess).not.to.have.been.called;
      });
    });

    it('pins balanced reads to the supported writer host and preserves schema and authentication', () => {
      const env = {
        POSTGREST_URL: 'http://data-svc-balanced.internal',
        POSTGREST_SCHEMA: 'public',
        POSTGREST_API_KEY: 'unit-only-key',
      };
      expect(createWriterPostgrestClient({ env })).to.equal(client);
      expect(createDataAccess).to.have.been.calledOnceWithExactly({
        postgrestUrl: 'http://data-svc.internal',
        postgrestSchema: 'public',
        postgrestApiKey: 'unit-only-key',
      }, console);
      expect(env.POSTGREST_URL).to.equal('http://data-svc-balanced.internal');
    });

    [
      'http://data-svc.internal',
      'http://localhost:3100',
      'http://127.0.0.1:3300',
      'http://[::1]:3300',
    ].forEach((url) => {
      it(`retains the direct writer endpoint ${url}`, () => {
        ['local', 'test'].forEach((environment) => {
          const env = { AWS_ENV: environment, POSTGREST_URL: url };
          expect(createWriterPostgrestClient({ env })).to.equal(client);
          expect(createDataAccess.lastCall.args[0].postgrestUrl).to.equal(url);
        });
      });
    });

    [
      'http://unverified.example',
      'https://unverified.example',
      'http://data-svc-balanced.internal:8080',
      'https://data-svc.internal',
    ].forEach((url) => {
      it(`refuses unverified primary routing ${url}`, () => {
        expect(() => createWriterPostgrestClient({ env: { POSTGREST_URL: url } }))
          .to.throw('Writer-consistent PostgREST routing is unsupported');
        expect(createDataAccess).not.to.have.been.called;
      });
    });

    it('refuses missing routing configuration without creating a client', () => {
      expect(() => createWriterPostgrestClient({ env: {} }))
        .to.throw('POSTGREST_URL is not configured for writer-consistent access');
      expect(createDataAccess).not.to.have.been.called;
    });

    [
      { failure: new TypeError('private writer URL https://private.example'), errorName: 'TypeError' },
      {
        failure: Object.assign(new Error('private writer configuration'), {
          name: 'https://private.example',
        }),
        errorName: 'UnknownError',
      },
    ].forEach(({ failure, errorName }) => {
      it(`reports only the safe ${errorName} class when writer client construction fails`, () => {
        const log = { error: sinon.stub() };
        createDataAccess.throws(failure);
        let error;
        try {
          createWriterPostgrestClient({
            env: { POSTGREST_URL: 'http://data-svc.internal' },
          }, log);
        } catch (caught) {
          error = caught;
        }
        expect(error).to.include({
          status: 503, code: 'shared_site_admission_unavailable', retryable: false,
        });
        expect(error.message).to.equal('Writer-consistent PostgREST client is unavailable');
        expect(log.error).to.have.been.calledOnceWithExactly('Writer-consistent PostgREST client construction failed', { errorName });
        expect(JSON.stringify(log.error.args)).not.to.include('private');
        expect(JSON.stringify(log.error.args)).not.to.include('https://');
      });
    });

    it('accepts an explicit default internal port', () => {
      createWriterPostgrestClient({ env: { POSTGREST_URL: 'http://data-svc-balanced.internal:80' } });
      expect(createDataAccess.firstCall.args[0].postgrestUrl).to.equal('http://data-svc.internal');
    });
  });

  afterEach(() => {
    sinon.restore();
  });

  it('throws when POSTGREST_URL is not configured', async () => {
    const context = { env: {} };
    await expect(dataAccess(mockFn)(request, context))
      .to.be.rejectedWith('POSTGREST_URL is not configured');
    expect(dataAccessV3).to.not.have.been.called;
    expect(mockFn).to.not.have.been.called;
  });

  it('throws when context has no env at all', async () => {
    const context = {};
    await expect(dataAccess(mockFn)(request, context))
      .to.be.rejectedWith('POSTGREST_URL is not configured');
    expect(dataAccessV3).to.not.have.been.called;
  });

  it('delegates to the V3 data-access when POSTGREST_URL is present', async () => {
    const context = { env: { POSTGREST_URL: 'https://data-svc.example.com' } };
    const result = await dataAccess(mockFn)(request, context);

    expect(result).to.equal('v3-result');
    expect(dataAccessV3).to.have.been.calledOnceWithExactly(mockFn);
    expect(innerMiddleware).to.have.been.calledOnceWithExactly(request, context);
  });
});
