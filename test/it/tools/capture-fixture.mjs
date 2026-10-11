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

/*
 * Captures a real opportunity and its suggestions into an IT seed fixture.
 *
 * Why this exists: the opportunity-view fixtures are deliberately captured from production rather
 * than invented, because real producer data pins things a hand-written fixture gets wrong (period
 * id spelling, decimal TTFB, genuine zeros). This script makes that repeatable, so a fixture can
 * be regenerated when a producer changes shape instead of being hand-patched.
 *
 * It reads through PostgREST as you, trims by an explicit diversity rule rather than a slice, and
 * anonymises customer content on the way in.
 *
 *   POSTGREST_URL=https://<host> node test/it/tools/capture-fixture.mjs \
 *     --oppty <uuid> --name cited --out test/it/postgres/seed-data/opportunity-view-cited.js \
 *     --id a8111111-1111-4111-b111-111111111111 [--max 25] [--keep-urls] \
 *     [--vocabulary ./local-vocabulary.json]
 *
 * Needs `mysticat auth token --env prod`. Review the generated file before committing it: this
 * script anonymises paths and drops known customer-content fields, but it cannot know every field
 * a new producer might add.
 *
 * `--vocabulary` is how PRODUCT names get out. The brand token and the host are one word each and
 * are handled above; a tenant's product line is a vocabulary ("<Product> Chair", slugs inside S3
 * keys, heading anchors derived from them), and no rule can infer it. Pass a JSON object of
 * `{ "RealName": "SyntheticName" }`: each pair is applied case-preservingly to every string,
 * object keys included, and every source term joins the residue needles, so the write is REFUSED
 * if one survives anywhere in the output. Keep that file out of the repo (it names the tenant) —
 * the point is that the committed fixture never does.
 */

import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const BASE = process.env.POSTGREST_URL;
if (!BASE) {
  throw new Error('Set POSTGREST_URL to the PostgREST base URL');
}

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) {
    return fallback;
  }
  const next = process.argv[i + 1];
  return next === undefined || next.startsWith('--') ? true : next;
}

const OPPTY = arg('oppty');
const NAME = arg('name');
const OUT = arg('out');
const FIXTURE_ID = arg('id');
const MAX = Number(arg('max', 25));
// The brand token to redact from prose. Defaults to the first label of the site's own host, which
// is the brand for every tenant captured so far; pass it explicitly when the two differ.
const BRAND = arg('brand', undefined);
const KEEP_URLS = arg('keep-urls', false) === true;
// Product-name mapping; see the header. A path, because a tenant's vocabulary does not belong in
// shell history any more than it belongs in the repo.
const VOCABULARY_PATH = arg('vocabulary', undefined);
const vocabulary = typeof VOCABULARY_PATH === 'string'
  ? Object.entries(JSON.parse(readFileSync(VOCABULARY_PATH, 'utf8')))
  : [];
if (vocabulary.some(([from, to]) => !from || typeof to !== 'string' || !to)) {
  throw new Error('--vocabulary must be a JSON object of non-empty { "RealName": "SyntheticName" }');
}
// Fields removed from `data` outright: customer content the view never reads.
const DROP = String(arg('drop', '')).split(',').filter(Boolean);
// Fields excluded from facet auto-detection: measures, which are data but not dimensions.
const NO_FACET = String(arg('no-facet', '')).split(',').filter(Boolean);
if (!OPPTY || !NAME || !OUT || !FIXTURE_ID) {
  throw new Error('Required: --oppty <uuid> --name <exportPrefix> --out <path> --id <fixtureUuid>');
}

const token = execSync('mysticat auth token --env prod', { encoding: 'utf8' }).trim();
const get = async (path) => {
  const res = await fetch(`${BASE}/${path}`, {
    headers: { Authorization: `Bearer ${token}`, Range: '0-19999' },
  });
  if (!res.ok) {
    throw new Error(`${path} -> HTTP ${res.status}`);
  }
  return res.json();
};

const [opportunity] = await get(`opportunities?select=*&id=eq.${OPPTY}`);
if (!opportunity) {
  throw new Error(`No opportunity ${OPPTY}`);
}
const suggestions = await get(`suggestions?select=*&opportunity_id=eq.${OPPTY}&order=id.asc`);
const [site] = await get(`sites?select=base_url&id=eq.${opportunity.site_id}`);
const sourceHost = (() => {
  try {
    return new URL(site?.base_url ?? '').hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
})();
if (!sourceHost) {
  throw new Error(`Could not resolve the site host for ${opportunity.site_id}; refusing to capture`);
}
const brand = String(BRAND ?? sourceHost.split('.')[0]).toLowerCase();

/* -------------------------------------------------------------------------------------------- */
/* Trim: one row per distinct value of every low-cardinality scalar in `data`, plus the rows
   with */
/* the deepest nested arrays (those drive aggregation), plus a few of each non-primary
   status. */
/* Deterministic: input is id-ordered and every clause takes a
   prefix. */
/* -------------------------------------------------------------------------------------------- */
const scalar = (v) => v === null || ['string', 'number', 'boolean'].includes(typeof v);
const dataKeys = [...new Set(suggestions.flatMap((s) => Object.keys(s.data ?? {})))];
const facetKeys = dataKeys.filter((k) => {
  if (NO_FACET.includes(k) || DROP.includes(k)) {
    return false;
  }
  const values = suggestions.map((s) => s.data?.[k]).filter(scalar);
  if (values.length !== suggestions.length) {
    return false;
  }
  const distinct = new Set(values).size;
  // A hard ceiling, not a proportion of the feed: above ~20 distinct values a field is a measure
  // or free prose, and treating it as a dimension makes the trim keep hundreds of near-identical
  // rows instead of a reviewable sample.
  if (distinct < 2 || distinct > 20) {
    return false;
  }
  // Free prose is never a dimension, however few distinct values it happens to have.
  return !values.some((v) => typeof v === 'string' && v.length > 60);
});
const arrayKeys = dataKeys.filter((k) => suggestions.some((s) => Array.isArray(s.data?.[k])));

const picked = new Map();
const why = new Map();
const take = (rows, n, reason) => rows.slice(0, n).forEach((r) => {
  if (!picked.has(r.id)) {
    picked.set(r.id, r);
    why.set(r.id, reason);
  }
});
const statuses = [...new Set(suggestions.map((s) => s.status))];
const primary = statuses.includes('NEW') ? 'NEW' : statuses[0];
const main = suggestions.filter((s) => s.status === primary);

facetKeys.forEach((k) => {
  [...new Set(main.map((s) => s.data[k]))]
    .sort((a, b) => String(a).localeCompare(String(b)))
    .forEach((v) => take(main.filter((s) => s.data[k] === v), 1, `${k}=${v}`));
});
arrayKeys.forEach((k) => {
  const byDepth = [...main]
    .sort((a, b) => (b.data[k]?.length ?? 0) - (a.data[k]?.length ?? 0));
  take(byDepth, 2, `${k}:deep`);
});
statuses.filter((s) => s !== primary)
  .forEach((s) => take(suggestions.filter((r) => r.status === s), 2, `status:${s}`));
take(main, Math.max(0, MAX - picked.size), 'fill');

const selected = [...picked.values()].sort((a, b) => (a.id < b.id ? -1 : 1));

/* -------------------------------------------------------------------------------------------- */
/* Anonymise: rewrite URL-ish strings to synthetic paths, and replace every field the view
   cannot */
/* read with a private marker so customer content becomes a non-leakage assertion
   instead. */
/* -------------------------------------------------------------------------------------------- */
const URLISH = /^(https?:\/\/|\/)/;
// A URL ANYWHERE in a string, not only at the start: producer prose (AI summaries, prompts,
// titles) embeds them, and anchoring the match left the tenant's own links in the fixture.
const EMBEDDED_URL = /https?:\/\/[^\s<>"')\]]+/g;
// Any version and any variant, not just v1-v5 with the [89ab] variant nibble: a producer that
// moves to UUIDv7 would otherwise have its real ids copied through unremapped.
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const seen = new Map();
const counters = new Map();
const ids = new Map();
/** Stable synthetic id per real id, so cross-references inside the fixture still line up. */
const syntheticId = (value) => {
  if (!ids.has(value)) {
    const n = ids.size + 1;
    ids.set(value, `5e${String(n).padStart(6, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`);
  }
  return ids.get(value);
};
/*
 * Case-preserving brand redaction: `Acme` -> `Examplebrand`, `acme` -> `examplebrand`. The example
 * is deliberately not a real tenant: the residue check below reads the file it GENERATES, not this
 * source, so a real brand named here would be a leak nothing catches. The pattern is escaped
 * because `--brand` is free-form input and a stray `.` or `(` would otherwise match far too much,
 * or throw.
 */
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const redactBrand = (text) => text.replace(new RegExp(escapeRegExp(brand), 'gi'), (m) => (
  m[0] === m[0].toUpperCase() ? 'Examplebrand' : 'examplebrand'
));
/*
 * Case-preserving vocabulary rewrite: `Snug` -> `Studio`, `snug` -> `studio`, `SNUG` -> `STUDIO`.
 * Applied with no word boundary on purpose, because these names arrive glued into slugs and
 * anchors (`products-<name>-square-arm-covers`, `h2#the-<name>-chair-...`) where a boundary would
 * miss them.
 */
const redactVocabulary = (text) => vocabulary.reduce((acc, [from, to]) => acc.replace(
  new RegExp(escapeRegExp(from), 'gi'),
  (m) => {
    if (m === m.toUpperCase() && m !== m.toLowerCase()) {
      return to.toUpperCase();
    }
    return m[0] === m[0].toUpperCase() ? to : to.toLowerCase();
  },
), text);
const redactHost = (text) => text
  .replace(new RegExp(`(?:www\\.)?${escapeRegExp(sourceHost)}`, 'gi'), 'www.example.test');
const synthetic = (value, group) => {
  if (seen.has(value)) {
    return seen.get(value);
  }
  if (value === '/') {
    seen.set(value, '/');
    return '/';
  }
  const slug = String(group ?? 'page').toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'page';
  const n = (counters.get(slug) ?? 0) + 1;
  counters.set(slug, n);
  const path = `/${slug}/item-${String(n).padStart(2, '0')}`;
  const out = value.startsWith('http') ? `https://www.example.test${path}` : path;
  seen.set(value, out);
  return out;
};
const scrub = (node, group) => {
  if (Array.isArray(node)) {
    return node.map((n) => scrub(n, group));
  }
  if (node !== null && typeof node === 'object') {
    // Keys as well as values: several producers key a map BY the customer's URL path, so scrubbing
    // only values left the paths sitting in the keys.
    return Object.fromEntries(Object.entries(node)
      .map(([k, v]) => [typeof k === 'string' ? scrub(k, group) : k, scrub(v, group)]));
  }
  if (typeof node !== 'string') {
    return node;
  }
  if (!KEEP_URLS && URLISH.test(node)) {
    return synthetic(node, group);
  }
  // Prose: rewrite each embedded URL through the same synthetic map (so a link that also appears
  // as a row URL stays consistent), then the bare host, then the brand, then any real id.
  let text = KEEP_URLS ? node : node.replace(EMBEDDED_URL, (url) => synthetic(url, group));
  text = redactHost(text);
  // Vocabulary BEFORE brand: a product name that contains the brand ("<Brand> Classic") would
  // otherwise have its brand half rewritten first and never match its own mapping key.
  text = redactVocabulary(text);
  text = redactBrand(text);
  return text.replace(UUID, (id) => syntheticId(id));
};

const rows = selected.map((s) => {
  const group = s.data?.category ?? s.data?.checkType;
  const kept = Object.fromEntries(Object.entries(s.data ?? {})
    .filter(([k]) => !DROP.includes(k)));
  return {
    ...s,
    id: syntheticId(s.id),
    data: { ...scrub(kept, group), privatePrompt: 'not public' },
  };
});

/* -------------------------------------------------------------------------------------------- */
const lit = (v) => JSON.stringify(v);
const file = `/*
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

/* eslint-disable max-len -- generated data file: stored prose is kept verbatim, not reflowed. */

import { SITE_1_ID } from '../../shared/seed-ids.js';

// GENERATED by test/it/tools/capture-fixture.mjs from a real ${opportunity.type} opportunity
// (production, an internal test tenant). Regenerate rather than hand-patch when the producer
// changes shape; review the diff before committing.
//
// Trimmed to ${rows.length} of ${suggestions.length} suggestions by the tool's diversity rule:
// one row per distinct value of every low-cardinality stored scalar
// (${facetKeys.join(', ') || 'none'}), the rows with the deepest
// nested arrays (${arrayKeys.join(', ') || 'none'}), and a sample of
// every non-primary status (${statuses.join(', ')}).
//
// Customer URL paths (including URLs embedded in prose) are rewritten to synthetic paths keyed by
// their stored category, the site host and brand name are redacted, real ids are mapped to
// synthetic ones${DROP.length ? `, the
// view-irrelevant customer field(s) ${DROP.join(', ')} are dropped` : ''}, and \`privatePrompt\` plus
// \`updated_by\` are seeded markers asserted never to reach the response.
export const ${NAME}Opportunities = [
  {
    id: '${FIXTURE_ID}',
    site_id: SITE_1_ID,
    type: ${lit(opportunity.type)},
    origin: ${lit(opportunity.origin)},
    status: ${lit(opportunity.status)},
    title: ${lit(scrub(opportunity.title, 'report'))},
    description: ${lit(scrub(opportunity.description, 'report'))},
    tags: ${lit(scrub(opportunity.tags, 'report'))},
    guidance: ${lit(scrub(opportunity.guidance, 'report'))},
    data: ${lit({ ...scrub(opportunity.data, 'report'), privatePrompt: 'not public' })},
    runbook: 'https://internal.example/${NAME}',
    updated_by: 'private-seeder',
    created_at: ${lit(opportunity.created_at)},
    updated_at: ${lit(opportunity.updated_at)},
  },
];

export const ${NAME}Suggestions = [
${rows.map((s) => `  {
    id: ${lit(s.id)},
    opportunity_id: '${FIXTURE_ID}',
    type: ${lit(s.type)},
    rank: ${lit(s.rank)},
    status: ${lit(s.status)},
    data: ${lit(s.data)},
    updated_by: 'private-seeder',
    created_at: ${lit(s.created_at)},
    updated_at: ${lit(s.updated_at)},
  },`).join('\n')}
];
`;
/*
 * The last line of defence, and the reason the rest can be trusted: no amount of field-by-field
 * scrubbing can anticipate every place a producer puts the tenant's name, so the generated text
 * is checked as text. A hit is a bug in the rules above, not something to wave through.
 */
const residue = [brand, sourceHost, ...vocabulary.map(([from]) => from)].filter(Boolean)
  .map((needle) => [needle, file.match(new RegExp(`.{0,60}${escapeRegExp(needle)}.{0,60}`, 'i'))])
  .filter(([, match]) => match !== null);
if (residue.length) {
  const detail = residue.map(([needle, match]) => `  ${needle}: ...${match[0]}...`).join('\n');
  throw new Error(`Refusing to write ${OUT}: the tenant is still named in the output.\n${detail}`);
}
writeFileSync(OUT, file);
const report = [
  OUT,
  `  type: ${opportunity.type}`,
  `  kept ${rows.length} of ${suggestions.length}`,
  `  statuses: ${[...new Set(rows.map((r) => r.status))].sort().join(', ')}`,
  `  facet keys: ${facetKeys.join(', ') || '(none)'}`,
  `  array keys: ${arrayKeys.join(', ') || '(none)'}`,
].join('\n');
process.stdout.write(`${report}\n`);
