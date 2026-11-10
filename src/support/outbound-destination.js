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

import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

import { isPublicHostname } from './url-utils.js';

/*
 * Destination policy for URLs this service fetches, or hands to a worker that fetches,
 * on a caller's behalf (LLMO-8164). A URL is allowed only when it is http(s) on the
 * default port, carries no credentials, names a public domain (`isPublicHostname`), and
 * EVERY address its name resolves to is public. A resolver error or an empty answer is
 * a denial.
 *
 * This is an early rejection, not the connection boundary: a name can resolve
 * differently by the time a worker connects. Workers that fetch must enforce the same
 * policy when they connect. In this service, `pinnedHttp.head` connects to the
 * address that was checked, so the probe it makes cannot be rebound.
 */

// Non-public IPv4 ranges (RFC 6890 special-purpose registry).
const NON_PUBLIC_IPV4 = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

// Non-public IPv6 ranges, plus every prefix that embeds an IPv4 address
// (IPv4-compatible, IPv4-mapped, IPv4-translated, NAT64, 6to4, Teredo): those are
// denied outright rather than decoded, so an embedded private address can never pass.
const NON_PUBLIC_IPV6 = [
  ['::', 96],
  ['::ffff:0:0', 96],
  ['::ffff:0:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['5f00::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
];

// One list per family: a single BlockList also matches an IPv4 address against its
// IPv4-mapped IPv6 form, so `::ffff:0:0/96` would deny every IPv4 address.
const NON_PUBLIC_V4 = new BlockList();
NON_PUBLIC_IPV4.forEach(([net, prefix]) => NON_PUBLIC_V4.addSubnet(net, prefix, 'ipv4'));
const NON_PUBLIC_V6 = new BlockList();
NON_PUBLIC_IPV6.forEach(([net, prefix]) => NON_PUBLIC_V6.addSubnet(net, prefix, 'ipv6'));

/**
 * True when `address` is not a public unicast IP address. Anything that is not a
 * plain IPv4/IPv6 address (including a zone-scoped IPv6 address) counts as non-public.
 *
 * @param {string} address - An IP address, e.g. from a DNS answer.
 * @returns {boolean}
 */
export function isNonPublicAddress(address) {
  const family = isIP(address);
  if (family === 0 || address.includes('%')) {
    return true;
  }
  return family === 4
    ? NON_PUBLIC_V4.check(address, 'ipv4')
    : NON_PUBLIC_V6.check(address, 'ipv6');
}

// A name that does not exist is a permanent denial; anything else (timeout,
// SERVFAIL, resolver unreachable) is transient, and callers may retry.
const DNS_NOT_FOUND_CODES = new Set(['ENOTFOUND', 'ENODATA']);
export const DNS_TIMEOUT_MS = 2000;
// `dns.lookup` runs on the libuv threadpool (4 threads by default). Running more
// lookups at once only queues them, and a queued lookup would burn its timeout
// before it started; the timeout cannot cancel `getaddrinfo` either.
export const DNS_CONCURRENCY = 4;
// Hint for callers that get a 503 for a transient resolver failure.
export const DNS_RETRY_AFTER_SECONDS = 5;

/**
 * DNS seam. Tests stub `lookupAll` so unit runs never resolve real names.
 */
export const outboundDns = {
  lookupAll: (hostname) => dnsLookup(hostname, { all: true, verbatim: true }),
};

function lookupWithTimeout(hostname) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error('DNS lookup timed out'), { code: 'ETIMEOUT' }));
    }, DNS_TIMEOUT_MS);
  });
  return Promise.race([outboundDns.lookupAll(hostname), timeout])
    .finally(() => clearTimeout(timer));
}

function deny(reason, hostname = null) {
  return { allowed: false, reason, hostname };
}

// One lookup per hostname per request; the cached promise never rejects.
function cachedLookup(hostname, answers) {
  if (!answers.has(hostname)) {
    answers.set(hostname, lookupWithTimeout(hostname).then(
      (result) => ({ result }),
      (error) => ({ error }),
    ));
  }
  return answers.get(hostname);
}

// The checks that need no DNS. Returns the parsed URL, or a denial.
function checkSyntax(urlString) {
  let url;
  try {
    url = new URL(urlString);
  } catch {
    return deny('invalid-url');
  }
  const { hostname } = url;
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return deny('scheme', hostname);
  }
  if (url.username || url.password) {
    return deny('credentials', hostname);
  }
  // WHATWG URL drops a default port, so any remaining port is a non-default one.
  if (url.port !== '') {
    return deny('port', hostname);
  }
  if (!isPublicHostname(hostname)) {
    return deny('non-public-hostname', hostname);
  }
  return { allowed: true, url };
}

/**
 * The DNS-free half of the destination policy, for code that validates a URL it will
 * store or hand on rather than fetch now (e.g. the LLMO onboarding base URL).
 *
 * Denial reasons: `invalid-url`, `scheme`, `credentials`, `port`, `non-public-hostname`.
 *
 * @param {string} urlString
 * @returns {{allowed: true, url: URL} | {allowed: false, reason: string, hostname: (string|null)}}
 */
export function checkDestinationSyntax(urlString) {
  return checkSyntax(urlString);
}

// The DNS half of the policy for one hostname that passed `checkSyntax`.
async function classifyHost(hostname, answers) {
  const { result, error } = await cachedLookup(hostname, answers);
  if (error) {
    return deny(DNS_NOT_FOUND_CODES.has(error.code) ? 'dns-not-found' : 'dns-unavailable', hostname);
  }
  if (!Array.isArray(result) || result.length === 0) {
    return deny('dns-empty', hostname);
  }
  if (result.some(({ address }) => isNonPublicAddress(address))) {
    return deny('non-public-address', hostname);
  }
  // Pin IPv4 when there is one: Lambda networking may have no IPv6 route.
  const pinned = result.find(({ family }) => family === 4) ?? result[0];
  return { allowed: true, address: pinned.address, family: pinned.family };
}

/**
 * Checks one URL against the destination policy.
 *
 * Denial reasons: `invalid-url`, `scheme`, `credentials`, `port`,
 * `non-public-hostname`, `dns-not-found`, `dns-unavailable` (transient: timeout or
 * resolver failure), `dns-empty`, `non-public-address`.
 *
 * @param {string} urlString - The URL to check.
 * @param {Map<string, Promise<object>>} [answers] - Per-request cache of DNS answers by
 *   hostname, so a batch of URLs on one host costs one lookup, and a later probe
 *   uses the same answer that approved the URLs.
 * @returns {Promise<{allowed: true, url: URL, address: string, family: number}
 *   | {allowed: false, reason: string, hostname: (string|null)}>}
 */
export async function resolvePublicDestination(urlString, answers = new Map()) {
  const syntax = checkSyntax(urlString);
  if (!syntax.allowed) {
    return syntax;
  }
  const { url } = syntax;
  const { hostname } = url;
  const decision = await classifyHost(hostname, answers);
  return decision.allowed ? { ...decision, url } : decision;
}

/**
 * Checks every URL in a batch. Returns the first denial, or null when all are allowed.
 * Every URL passes the checks that need no DNS before any lookup runs; distinct
 * hostnames are then resolved at most `DNS_CONCURRENCY` at a time.
 *
 * @param {unknown[]} urls
 * @param {Map<string, Promise<object>>} [answers] - See `resolvePublicDestination`.
 * @returns {Promise<{allowed: false, reason: string, hostname: (string|null)}|null>}
 */
export async function findNonPublicDestination(urls, answers = new Map()) {
  const hostnames = new Set();
  for (const candidate of urls) {
    const syntax = checkSyntax(candidate);
    if (!syntax.allowed) {
      return syntax;
    }
    hostnames.add(syntax.url.hostname);
  }

  const pending = [...hostnames];
  const worker = async () => {
    while (pending.length > 0) {
      // eslint-disable-next-line no-await-in-loop -- bounded by DNS_CONCURRENCY workers
      const decision = await classifyHost(pending.shift(), answers);
      if (!decision.allowed) {
        // One denial rejects the batch: start no further lookups.
        pending.length = 0;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(DNS_CONCURRENCY, pending.length) }, worker));

  // Every looked-up hostname is cached, so this only classifies the answers. After
  // an early stop some hostnames were never looked up; a cached denial exists then.
  for (const candidate of urls) {
    if (answers.has(new URL(candidate).hostname)) {
      // eslint-disable-next-line no-await-in-loop -- cache hits, no I/O
      const decision = await resolvePublicDestination(candidate, answers);
      if (!decision.allowed) {
        return decision;
      }
    }
  }
  return null;
}

/**
 * A `lookup` for `http(s).request` that always returns the already-checked address,
 * whatever name it is asked for, so the connection cannot be rebound.
 *
 * @param {string} address
 * @param {number} family
 * @returns {Function}
 */
export function pinnedLookup(address, family) {
  return (hostname, options, callback) => {
    if (options?.all) {
      callback(null, [{ address, family }]);
    } else {
      callback(null, address, family);
    }
  };
}

/**
 * HTTP seam for probes that must connect to a checked address. Redirects are never
 * followed. Tests stub `head`.
 */
export const pinnedHttp = {
  /**
   * @param {{url: URL, address: string, family: number}} destination - An allowed
   *   result of `resolvePublicDestination`.
   * @param {number} timeoutMs
   * @returns {Promise<{status: number}>}
   */
  head({ url, address, family }, timeoutMs) {
    const client = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer;
      // Settles exactly once, whichever of response end, error, timeout or close
      // comes first.
      const settle = (fn, value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          fn(value);
        }
      };
      // `agent: false`: a fresh connection every time. The default agent pools
      // keep-alive sockets by host:port, so a socket opened earlier with ordinary
      // DNS could otherwise be reused and bypass the pinned address.
      const request = client.request(url, {
        method: 'HEAD',
        headers: { 'Content-Type': 'application/json' },
        lookup: pinnedLookup(address, family),
        agent: false,
      }, (response) => {
        response.on('end', () => settle(resolve, { status: response.statusCode }));
        response.on('error', (error) => settle(reject, error));
        response.resume();
      });
      timer = setTimeout(() => {
        const error = new Error(`HEAD probe timed out after ${timeoutMs} ms`);
        error.name = 'TimeoutError';
        request.destroy(error);
        settle(reject, error);
      }, timeoutMs);
      request.on('error', (error) => settle(reject, error));
      // Last resort: the connection closed before the response completed.
      request.on('close', () => settle(reject, new Error('HEAD probe connection closed before the response completed')));
      request.end();
    });
  },
};
