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
import sinon from 'sinon';

import {
  resolveBrand24ProjectId,
  parseBrand24ProjectIds,
  clearProjectIdsMemo,
  PROJECT_IDS_ENV_VAR,
} from '../../../src/support/market-discovery/project-resolver.js';

const BRAND_ID = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
const OTHER_BRAND_ID = '9f8e7d6c-5b4a-4938-8271-6f5e4d3c2b1a';

const envWith = (map) => ({ [PROJECT_IDS_ENV_VAR]: JSON.stringify(map) });

describe('Brand24 project resolver', () => {
  const sandbox = sinon.createSandbox();

  let log;

  beforeEach(() => {
    // The parse is memoized per raw env string for the container's lifetime, so tests that reuse a
    // value would otherwise read the previous test's map.
    clearProjectIdsMemo();
    log = { error: sandbox.stub(), warn: sandbox.stub() };
  });

  afterEach(() => sandbox.restore());

  describe('parseBrand24ProjectIds', () => {
    it('returns an empty map when unset or blank', () => {
      expect(parseBrand24ProjectIds(undefined)).to.deep.equal({});
      expect(parseBrand24ProjectIds('')).to.deep.equal({});
      expect(parseBrand24ProjectIds('   ')).to.deep.equal({});
    });

    it('lowercases brand keys so a uuid in either case resolves', () => {
      const map = parseBrand24ProjectIds(JSON.stringify({ '2B3C4D5E-6F7A-4B8C-9D0E-1F2A3B4C5D6E': '1234567' }));
      expect(map).to.deep.equal({ [BRAND_ID]: '1234567' });
    });

    it('coerces a numeric project id to a string and trims it', () => {
      expect(parseBrand24ProjectIds(JSON.stringify({ [BRAND_ID]: 1234567 })))
        .to.deep.equal({ [BRAND_ID]: '1234567' });
      expect(parseBrand24ProjectIds(`{"${BRAND_ID}":" 1234567 "}`))
        .to.deep.equal({ [BRAND_ID]: '1234567' });
    });

    it('throws on malformed JSON', () => {
      expect(() => parseBrand24ProjectIds('{not json')).to.throw();
    });

    it('throws when the value is not a JSON object', () => {
      expect(() => parseBrand24ProjectIds('"a string"')).to.throw(PROJECT_IDS_ENV_VAR);
      expect(() => parseBrand24ProjectIds('[1,2]')).to.throw(PROJECT_IDS_ENV_VAR);
    });

    it('skips a non-numeric project id rather than rejecting the whole map', () => {
      // A path-traversal-shaped value must never reach the upstream URL, and one bad entry must
      // not deny every other brand.
      const map = parseBrand24ProjectIds(JSON.stringify({
        [BRAND_ID]: '../account/1',
        [OTHER_BRAND_ID]: '1234567',
      }), log);

      expect(map).to.deep.equal({ [OTHER_BRAND_ID]: '1234567' });
      expect(log.warn).to.have.been.calledWithMatch(/skipping brand/);
    });

    it('skips an empty project id', () => {
      expect(parseBrand24ProjectIds(JSON.stringify({ [BRAND_ID]: '' }), log)).to.deep.equal({});
    });

    it('skips a key that is not a brand uuid, since it could never be matched', () => {
      // The lookup key is always a resolved brand uuid, so a name or a typo is a silent no-op.
      const map = parseBrand24ProjectIds(JSON.stringify({
        'Test Brand': '1234567',
        'not-a-uuid': '7654321',
        [OTHER_BRAND_ID]: '9999999',
      }), log);

      expect(map).to.deep.equal({ [OTHER_BRAND_ID]: '9999999' });
      expect(log.warn).to.have.been.calledWithMatch(/key is not a brand uuid/);
    });
  });

  describe('resolveBrand24ProjectId', () => {
    it('resolves a configured brand to its project id', async () => {
      const env = envWith({ [BRAND_ID]: '1234567' });
      expect(await resolveBrand24ProjectId(BRAND_ID, { env, log }))
        .to.deep.equal({ ok: true, projectId: '1234567' });
    });

    it('resolves regardless of the case the brand uuid arrives in', async () => {
      const env = envWith({ [BRAND_ID]: '1234567' });
      expect(await resolveBrand24ProjectId(BRAND_ID.toUpperCase(), { env, log }))
        .to.deep.equal({ ok: true, projectId: '1234567' });
    });

    it('returns 404 for a brand absent from the map', async () => {
      const env = envWith({ [BRAND_ID]: '1234567' });
      const result = await resolveBrand24ProjectId(OTHER_BRAND_ID, { env, log });
      expect(result).to.deep.include({ ok: false, status: 404 });
      expect(result.message).to.include('not configured for this brand');
    });

    it('returns 404 when nothing is configured at all', async () => {
      expect(await resolveBrand24ProjectId(BRAND_ID, { env: {}, log }))
        .to.deep.include({ ok: false, status: 404 });
    });

    it('returns 400 without a brand id', async () => {
      expect(await resolveBrand24ProjectId('', { env: {}, log }))
        .to.deep.include({ ok: false, status: 400 });
    });

    it('returns 500 with no provider or env detail in the message when the map is unparseable', async () => {
      const result = await resolveBrand24ProjectId(BRAND_ID, {
        env: { [PROJECT_IDS_ENV_VAR]: '{not json' },
        log,
      });
      expect(result).to.deep.include({ ok: false, status: 500 });
      // The env var name is diagnostic, so it belongs in the log and not in the response.
      expect(log.error).to.have.been.calledWithMatch(PROJECT_IDS_ENV_VAR);
      expect(result.message).to.not.include(PROJECT_IDS_ENV_VAR);
      expect(result.message).to.not.match(/brand24/i);
    });

    it('keeps serving every other brand when one entry has an unusable project id', async () => {
      const env = {
        [PROJECT_IDS_ENV_VAR]: JSON.stringify({
          [BRAND_ID]: '1234567',
          [OTHER_BRAND_ID]: 'not-a-number',
        }),
      };

      // The good entry still resolves: one bad hand-edit must not take the surface down.
      expect(await resolveBrand24ProjectId(BRAND_ID, { env, log }))
        .to.deep.equal({ ok: true, projectId: '1234567' });
      // The bad one 404s rather than 500s, and is logged so it is fixable.
      expect(await resolveBrand24ProjectId(OTHER_BRAND_ID, { env, log }))
        .to.deep.include({ ok: false, status: 404 });
      expect(log.warn).to.have.been.calledWithMatch(/skipping brand/);
    });

    it('parses the env map once per distinct value', async () => {
      const env = envWith({ [BRAND_ID]: '1234567' });
      const spy = sandbox.spy(JSON, 'parse');

      await resolveBrand24ProjectId(BRAND_ID, { env, log });
      await resolveBrand24ProjectId(BRAND_ID, { env, log });
      await resolveBrand24ProjectId(OTHER_BRAND_ID, { env, log });
      expect(spy.callCount).to.equal(1);

      // A changed value is re-parsed rather than served from the memo.
      await resolveBrand24ProjectId(BRAND_ID, { env: envWith({ [BRAND_ID]: '7654321' }), log });
      expect(spy.callCount).to.equal(2);
    });
  });
});
