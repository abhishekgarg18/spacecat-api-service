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

import { isIP } from 'node:net';

// Storage syntax only: callers retain their own fetch-egress and vendor eligibility checks.
export function normalizeCompetitorUrl(value, name) {
  const invalid = () => {
    const error = new Error(`Competitor "${name}" requires a valid absolute HTTP(S) URL without credentials`);
    error.status = 400;
    error.code = 'invalid_competitor_url';
    return error;
  };
  if (typeof value !== 'string') {
    throw invalid();
  }
  const trimmed = value.trim();
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f-\u009f\\]/u.test(trimmed)) {
    throw invalid();
  }
  const parts = /^([hH][tT][tT][pP][sS]?):\/\/([^/?#]+)([/?#].*)?$/u.exec(trimmed);
  if (!parts || /[@%<>^|]/u.test(parts[2])) {
    throw invalid();
  }
  const authority = /^(\[[^\]]+\]|[^:[\]]+)(?::([0-9]+))?$/u.exec(parts[2]);
  if (!authority || (authority[2] !== undefined && Number(authority[2]) > 65535)) {
    throw invalid();
  }
  const hostname = authority[1];
  // Ordinary hostnames are reg-names, not a DNS/IPv4 policy. Validate IPv6 and
  // compatibility characters without WHATWG's host rewriting and IPv4 coercion.
  const invalidHostname = hostname.startsWith('[')
    ? isIP(hostname.slice(1, -1)) !== 6
    : /[/?#@:]/u.test(hostname.normalize('NFKC'));
  if (invalidHostname) {
    throw invalid();
  }
  return `${parts[1].toLowerCase()}://${hostname.toLowerCase()}${authority[2] === undefined ? '' : `:${authority[2]}`}${parts[3] || ''}`;
}

/**
 * Validate every explicit entry before deduplication or lifecycle/self filtering.
 * An omitted URL is checked against exact-name storage, but never copied into the patch.
 */
export function normalizeCompetitorInputs(competitors, existingRows = []) {
  if (competitors === undefined || competitors === null) {
    return competitors;
  }
  if (!Array.isArray(competitors)) {
    throw Object.assign(new Error('Competitors must be an array'), { status: 400 });
  }
  const existing = new Map(existingRows.map((row) => [row.name, row]));
  return competitors.map((entry, index) => {
    const name = typeof entry === 'string' ? entry : entry?.name;
    const label = name || `at index ${index}`;
    if (entry && Object.hasOwn(entry, 'url')) {
      return { ...entry, url: normalizeCompetitorUrl(entry.url, label) };
    }
    normalizeCompetitorUrl(existing.get(name)?.url, label);
    return entry;
  });
}
