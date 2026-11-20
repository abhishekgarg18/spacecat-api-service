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

import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Signed ABV self-invoke events (durable delivery D3). The api-service role is the shared
 * `spacecat-role-lambda-generic`, so IAM alone cannot tell the intake's own async invoke
 * from any other Lambda on that role invoking api-service. The intake therefore signs the
 * event and the router runs only events that verify:
 *
 *   event = { type, kid, issuedAt, fact, sig }
 *   sig   = hex(HMAC-SHA256(key[kid], type + "\n" + issuedAt + "\n" + fact))
 *
 * `fact` is the fact as a JSON STRING, so both sides sign and verify the same bytes. It is
 * named `fact`, not `body`: helix-universal turns a non-HTTP event's `body` into the body of
 * a method-less GET Request, which fetch refuses (see dispatch.js).
 *
 * Keys come from `ABV_SELF_INVOKE_KEYS` (JSON `{ kid: base64 key }`, each key >= 32 bytes;
 * shorter keys are ignored) and `ABV_SELF_INVOKE_KID` (the current signer). Every listed kid
 * verifies, so a rotation is: add the new key, switch the signer, drop the old key after
 * the maximum event age.
 */

/** Maximum async event age (D4 `maximum_event_age_in_seconds`). */
export const MAX_EVENT_AGE_S = 3600;
/** Allowed clock skew between the signing and the verifying invocation. */
export const CLOCK_SKEW_S = 300;

const MIN_KEY_BYTES = 32;
const SIG_HEX = /^[0-9a-f]{64}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/**
 * @param {object} env
 * @returns {Map<string, Buffer>} usable keys by kid; empty when unset or malformed.
 */
function parseKeys(env) {
  const keys = new Map();
  let raw;
  try {
    raw = JSON.parse(env?.ABV_SELF_INVOKE_KEYS ?? '');
  } catch {
    return keys;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return keys;
  }
  for (const [kid, value] of Object.entries(raw)) {
    if (typeof value === 'string') {
      const key = Buffer.from(value, 'base64');
      if (key.length >= MIN_KEY_BYTES) {
        keys.set(kid, key);
      }
    }
  }
  return keys;
}

function hmacHex(key, type, issuedAt, fact) {
  return createHmac('sha256', key).update(`${type}\n${issuedAt}\n${fact}`).digest('hex');
}

/**
 * Signs a self-invoke event with the current signer key.
 *
 * @param {{ type: string, fact: string }} input
 * @param {object} env
 * @param {number} [now] - epoch ms
 * @returns {{ type: string, kid: string, issuedAt: string, fact: string, sig: string }}
 * @throws {Error} when `fact` is not a string or the signer key is missing or unusable
 *   (the intake turns the throw into a 503, so BEP re-sends).
 */
export function signSelfInvoke({ type, fact }, env, now = Date.now()) {
  if (typeof fact !== 'string') {
    throw new Error('ABV self-invoke fact must be a JSON string');
  }
  const kid = env?.ABV_SELF_INVOKE_KID;
  const key = kid ? parseKeys(env).get(kid) : undefined;
  if (!key) {
    throw new Error('ABV self-invoke signing key unavailable (ABV_SELF_INVOKE_KID / ABV_SELF_INVOKE_KEYS)');
  }
  const issuedAt = new Date(now).toISOString();
  return {
    type, kid, issuedAt, fact, sig: hmacHex(key, type, issuedAt, fact),
  };
}

/**
 * Verifies a self-invoke event. Never throws.
 *
 * @param {object} event
 * @param {object} env
 * @param {number} [now] - epoch ms
 * @returns {{ ok: true, fact: string }
 *   | { ok: false, reason: 'unsigned'|'malformed'|'no-keys'|'unknown-kid'|'bad-sig'|'stale' }}
 */
export function verifySelfInvoke(event, env, now = Date.now()) {
  const {
    type, kid, issuedAt, fact, sig,
  } = event ?? {};
  if (sig === undefined && kid === undefined && issuedAt === undefined) {
    return { ok: false, reason: 'unsigned' };
  }
  if (typeof type !== 'string' || typeof kid !== 'string' || typeof sig !== 'string'
    || typeof fact !== 'string' || typeof issuedAt !== 'string' || !ISO_INSTANT.test(issuedAt)) {
    return { ok: false, reason: 'malformed' };
  }
  const keys = parseKeys(env);
  if (keys.size === 0) {
    return { ok: false, reason: 'no-keys' };
  }
  const key = keys.get(kid);
  if (!key) {
    return { ok: false, reason: 'unknown-kid' };
  }
  if (!SIG_HEX.test(sig)) {
    return { ok: false, reason: 'bad-sig' };
  }
  const expected = Buffer.from(hmacHex(key, type, issuedAt, fact), 'hex');
  if (!timingSafeEqual(expected, Buffer.from(sig, 'hex'))) {
    return { ok: false, reason: 'bad-sig' };
  }
  const issued = Date.parse(issuedAt);
  if (now - issued > (MAX_EVENT_AGE_S + CLOCK_SKEW_S) * 1000
    || issued - now > CLOCK_SKEW_S * 1000) {
    return { ok: false, reason: 'stale' };
  }
  return { ok: true, fact };
}

/**
 * Whether the transitional unsigned-accept window is open: only while `now` is before
 * `ABV_SELF_INVOKE_ACCEPT_UNSIGNED_UNTIL` (an ISO instant). Unset or unparsable = closed.
 *
 * @param {object} env
 * @param {number} [now] - epoch ms
 * @returns {boolean}
 */
export function unsignedWindowOpen(env, now = Date.now()) {
  const until = Date.parse(env?.ABV_SELF_INVOKE_ACCEPT_UNSIGNED_UNTIL ?? '');
  return Number.isFinite(until) && now < until;
}
