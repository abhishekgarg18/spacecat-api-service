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
import { createHmac } from 'node:crypto';
import {
  signSelfInvoke,
  verifySelfInvoke,
  unsignedWindowOpen,
  MAX_EVENT_AGE_S,
  CLOCK_SKEW_S,
} from '../../../src/support/abv-onboarding/signing.js';

const KEY_A = Buffer.alloc(32, 'a').toString('base64');
const KEY_B = Buffer.alloc(48, 'b').toString('base64');
const SHORT_KEY = Buffer.alloc(31, 'c').toString('base64');
const TYPE = 'abv-onboarding-run';
const FACT = JSON.stringify({ factId: 'f-1', domain: 'example.com' });
const NOW = Date.parse('2026-11-20T10:00:00Z');

const envWith = (keys, kid = 'k1') => ({
  ABV_SELF_INVOKE_KEYS: JSON.stringify(keys),
  ABV_SELF_INVOKE_KID: kid,
});
const ENV = envWith({ k1: KEY_A });

describe('ABV onboarding - self-invoke signing', () => {
  it('uses the D3 limits: 3600 s maximum event age plus 300 s clock skew', () => {
    expect(MAX_EVENT_AGE_S).to.equal(3600);
    expect(CLOCK_SKEW_S).to.equal(300);
  });

  describe('signSelfInvoke', () => {
    it('signs HMAC-SHA256(key, type \\n issuedAt \\n fact) with the current kid', () => {
      const event = signSelfInvoke({ type: TYPE, fact: FACT }, ENV, NOW);

      expect(event).to.have.all.keys('type', 'kid', 'issuedAt', 'fact', 'sig');
      expect(event).to.include({
        type: TYPE, kid: 'k1', issuedAt: '2026-11-20T10:00:00.000Z', fact: FACT,
      });
      const expected = createHmac('sha256', Buffer.from(KEY_A, 'base64'))
        .update(`${TYPE}\n2026-11-20T10:00:00.000Z\n${FACT}`)
        .digest('hex');
      expect(event.sig).to.equal(expected);
    });

    it('throws (fail closed) when the signer kid has no key', () => {
      expect(() => signSelfInvoke({ type: TYPE, fact: FACT }, envWith({ k1: KEY_A }, 'k2'), NOW))
        .to.throw(/signing key/);
    });

    it('throws when no keys are configured or the key map is not JSON', () => {
      expect(() => signSelfInvoke({ type: TYPE, fact: FACT }, {}, NOW)).to.throw(/signing key/);
      expect(() => signSelfInvoke(
        { type: TYPE, fact: FACT },
        { ABV_SELF_INVOKE_KEYS: '{not json', ABV_SELF_INVOKE_KID: 'k1' },
        NOW,
      )).to.throw(/signing key/);
    });

    it('refuses a key shorter than 32 bytes', () => {
      expect(() => signSelfInvoke({ type: TYPE, fact: FACT }, envWith({ k1: SHORT_KEY }), NOW))
        .to.throw(/signing key/);
    });

    it('refuses a non-string fact (both sides must sign the same bytes)', () => {
      expect(() => signSelfInvoke({ type: TYPE, fact: { factId: 'f-1' } }, ENV, NOW))
        .to.throw(/string/);
    });
  });

  describe('verifySelfInvoke', () => {
    const signed = (overrides = {}, env = ENV, now = NOW) => ({
      ...signSelfInvoke({ type: TYPE, fact: FACT }, env, now),
      ...overrides,
    });

    it('accepts its own signed event and returns the fact string', () => {
      expect(verifySelfInvoke(signed(), ENV, NOW)).to.deep.equal({ ok: true, fact: FACT });
    });

    it('rejects an unsigned (legacy-shape) event as unsigned', () => {
      const res = verifySelfInvoke({ type: TYPE, fact: JSON.parse(FACT) }, ENV, NOW);
      expect(res).to.deep.equal({ ok: false, reason: 'unsigned' });
    });

    it('rejects a tampered fact, type or issuedAt as bad-sig', () => {
      expect(verifySelfInvoke(signed({ fact: FACT.replace('example', 'evil') }), ENV, NOW).reason)
        .to.equal('bad-sig');
      expect(verifySelfInvoke(signed({ type: 'other' }), ENV, NOW).reason).to.equal('bad-sig');
      expect(verifySelfInvoke(signed({ issuedAt: '2026-11-20T09:59:59.000Z' }), ENV, NOW).reason)
        .to.equal('bad-sig');
    });

    it('rejects a sig of the wrong length or encoding without throwing', () => {
      expect(verifySelfInvoke(signed({ sig: 'abcd' }), ENV, NOW).reason).to.equal('bad-sig');
      expect(verifySelfInvoke(signed({ sig: 'z'.repeat(64) }), ENV, NOW).reason).to.equal('bad-sig');
    });

    it('rejects an unknown kid', () => {
      expect(verifySelfInvoke(signed({ kid: 'k9' }), ENV, NOW).reason).to.equal('unknown-kid');
    });

    it('rejects every event when no usable keys are configured', () => {
      const ev = signed();
      expect(verifySelfInvoke(ev, {}, NOW).reason).to.equal('no-keys');
      expect(verifySelfInvoke(ev, { ABV_SELF_INVOKE_KEYS: '{not json' }, NOW).reason).to.equal('no-keys');
      expect(verifySelfInvoke(ev, envWith({ k1: SHORT_KEY }), NOW).reason).to.equal('no-keys');
      expect(verifySelfInvoke(ev, { ABV_SELF_INVOKE_KEYS: '[]' }, NOW).reason).to.equal('no-keys');
      expect(verifySelfInvoke(ev, { ABV_SELF_INVOKE_KEYS: 'null' }, NOW).reason).to.equal('no-keys');
      expect(verifySelfInvoke(ev, envWith({ k1: 42 }), NOW).reason).to.equal('no-keys');
    });

    it('accepts an event at the maximum age plus skew and rejects one a second older', () => {
      const ev = signed();
      const limit = NOW + (MAX_EVENT_AGE_S + CLOCK_SKEW_S) * 1000;
      expect(verifySelfInvoke(ev, ENV, limit).ok).to.equal(true);
      expect(verifySelfInvoke(ev, ENV, limit + 1000)).to.deep.equal({ ok: false, reason: 'stale' });
    });

    it('rejects an issuedAt more than the clock skew in the future', () => {
      const ev = signed({}, ENV, NOW + (CLOCK_SKEW_S + 1) * 1000);
      expect(verifySelfInvoke(ev, ENV, NOW).reason).to.equal('stale');
    });

    it('rejects malformed signed events (non-string fact, non-ISO issuedAt, non-string sig)', () => {
      expect(verifySelfInvoke(signed({ fact: JSON.parse(FACT) }), ENV, NOW).reason).to.equal('malformed');
      expect(verifySelfInvoke(signed({ issuedAt: 'yesterday' }), ENV, NOW).reason).to.equal('malformed');
      expect(verifySelfInvoke(signed({ sig: 42 }), ENV, NOW).reason).to.equal('malformed');
      expect(verifySelfInvoke(signed({ kid: undefined }), ENV, NOW).reason).to.equal('malformed');
    });

    it('accepts every listed kid, so a rotation keeps in-flight events valid', () => {
      const oldSigner = envWith({ k1: KEY_A, k2: KEY_B }, 'k1');
      const newSigner = envWith({ k1: KEY_A, k2: KEY_B }, 'k2');
      expect(verifySelfInvoke(signed({}, oldSigner), newSigner, NOW).ok).to.equal(true);
      expect(verifySelfInvoke(signed({}, newSigner), oldSigner, NOW).ok).to.equal(true);
    });

    it('ignores a short key in the map but keeps verifying with the others', () => {
      const env = envWith({ k1: KEY_A, weak: SHORT_KEY }, 'k1');
      expect(verifySelfInvoke(signed({}, env), env, NOW).ok).to.equal(true);
      expect(verifySelfInvoke(signed({ kid: 'weak' }, env), env, NOW).reason).to.equal('unknown-kid');
    });
  });

  describe('unsignedWindowOpen', () => {
    it('is closed when unset or not a timestamp', () => {
      expect(unsignedWindowOpen({}, NOW)).to.equal(false);
      expect(unsignedWindowOpen({ ABV_SELF_INVOKE_ACCEPT_UNSIGNED_UNTIL: 'soon' }, NOW)).to.equal(false);
    });

    it('is open only before the configured instant', () => {
      const env = { ABV_SELF_INVOKE_ACCEPT_UNSIGNED_UNTIL: '2026-11-20T11:00:00Z' };
      expect(unsignedWindowOpen(env, NOW)).to.equal(true);
      expect(unsignedWindowOpen(env, Date.parse('2026-11-20T11:00:00Z'))).to.equal(false);
    });
  });
});
