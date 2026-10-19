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
 * Generates `brand-sites-vectors.json`, the fixture
 * `test/support/opportunity-view/brand-sites.test.js` holds the server's brand-to-site matcher
 * (`src/support/opportunity-view/brand-sites.js`) to.
 *
 * It cuts the matcher functions out of the UI checkout verbatim, runs them over the case lists
 * below, and writes what the UI answers. Nothing is re-implemented here, so a vector is the UI's
 * own result, not this repository's reading of it.
 *
 * Pinned UI revision: Adobe-AEM-Sites/project-elmo-ui @ b68134b55c18f8d44b98a8353a87b11aca9c9eb9
 * (src/utils/brandUtils.ts, src/utils/urlParser.ts). The brand loop moved from
 * `contexts/BrandContext.tsx` to `buildBrandUrlSiteIndex` in `utils/brandUtils.ts` (#232, #238),
 * unchanged.
 *
 * Run it from the repository root, with a checkout of the UI at the pinned revision:
 *
 *   PROJECT_ELMO_UI=/path/to/project-elmo-ui \
 *     node test/fixtures/opportunity-view/generate-brand-sites-vectors.mjs
 *
 * The output defaults to `brand-sites-vectors.json` beside this file; pass a path to write
 * elsewhere (to diff against the committed fixture first, for example). The UI functions are
 * TypeScript: this runs on the Node type stripping that ships with the Node version this
 * repository requires, and adds no dependency.
 *
 * When the UI matcher changes, bump `PINNED_SHA` here and in `docs/opportunity-view/CONTRACT.md`,
 * regenerate, and review the diff of the fixture: a changed expectation is a behavior change to
 * make in `brand-sites.js`.
 */

import {
  mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PINNED_SHA = 'b68134b55c18f8d44b98a8353a87b11aca9c9eb9';
const UI = process.env.PROJECT_ELMO_UI;
if (!UI) {
  throw new Error('Set PROJECT_ELMO_UI to a checkout of Adobe-AEM-Sites/project-elmo-ui at the pinned revision');
}
const SHA = execFileSync('git', ['-C', UI, 'rev-parse', 'HEAD']).toString().trim();
if (SHA !== PINNED_SHA) {
  throw new Error(`PROJECT_ELMO_UI is at ${SHA}, not the pinned ${PINNED_SHA}`);
}
const OUTPUT = process.argv[2] ?? fileURLToPath(new URL('./brand-sites-vectors.json', import.meta.url));

const brandUtils = readFileSync(join(UI, 'src/utils/brandUtils.ts'), 'utf8');
const urlParser = readFileSync(join(UI, 'src/utils/urlParser.ts'), 'utf8');

function slice(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  if (start < 0) {
    throw new Error(`missing ${startMarker}`);
  }
  const end = src.indexOf(endMarker, start);
  if (end < 0) {
    throw new Error(`missing ${endMarker}`);
  }
  return src.slice(start, end);
}

const functions = [
  slice(urlParser, 'export function parseUrlParts', '/** Whether a site'),
  slice(urlParser, 'export function composeBaseUrl', '/**\n * Returns the same URL with the host'),
  slice(brandUtils, 'const normalizeBaseUrlForCompare', '/**\n * Find the site whose base URL best matches'),
  slice(brandUtils, 'export const findMatchingSiteByUrl', '/**'),
].join('\n');

const workDir = mkdtempSync(join(tmpdir(), 'brand-sites-ui-'));
let ui;
try {
  const file = join(workDir, 'ui-functions.mts');
  writeFileSync(file, `type Site = { id: string; baseURL: string }\n${functions}\nexport { normalizeBaseUrlForCompare }\n`);
  ui = await import(pathToFileURL(file).href);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

const UUID = (n) => `019ee4aa-0000-7000-8000-${String(n).padStart(12, '0')}`;

const normalizeCases = [
  'https://www.samsung.com/sec/', 'https://samsung.com', 'samsung.com/sec', '  https://Example.COM/Path/  ',
  'http://example.com:8080/x', 'example.com', 'EXAMPLE.com/', 'https://example.com/', 'HTTP://EXAMPLE.COM',
  'https://www.example.com', 'www.example.com/Shop/Men/', 'ftp://example.com/x', 'not a url', 'https://exa mple.com/Path/',
  'https://[bad', '', '   ', 'https://example.com//', 'https://example.com/a//', 'example.com:443', 'https://example.com:8443/shop',
  'https://sub.example.com/', 'https://WWW.Example.com/UPPER', 'https://example.com/path?query=1#frag', 'https://xn--bcher-kva.example/',
  '//example.com/x', 'localhost:3000/app', 'https://www.www.example.com', 'www.',
];
const canonicalCases = [
  'https://www.example.com/story', 'https://example.com/story', 'EXAMPLE.com/story', ' https://nba.com/knicks ', 'nba.com/lakers',
  'http://www.example.com', 'https://example.com:8080/a', 'https://example.com.', 'https://example.com./a', '', '   ', null, undefined,
  'not a url', 'https://exa mple.com', 'https://[bad', 'https://WWW.EXAMPLE.COM/A', 'www.example.com', 'ftp://example.com/x',
  'https://sub.example.com/x', 'https://example.com:99999/x', 'example.com:8080',
  'https://exa mple.com/', 'https://[bad/',
];

const siteLists = {
  plain: [
    { id: UUID(1), baseURL: 'https://www.example.com' },
    { id: UUID(2), baseURL: 'https://shop.example.com' },
    { id: UUID(3), baseURL: 'https://other.org' },
  ],
  pathScoped: [
    { id: UUID(10), baseURL: 'https://example.com' },
    { id: UUID(11), baseURL: 'https://example.com/en' },
    { id: UUID(12), baseURL: 'https://example.com/en/shop' },
    { id: UUID(13), baseURL: 'https://example.com/sec' },
  ],
  equalLength: [
    { id: UUID(20), baseURL: 'https://a.com/x' },
    { id: UUID(21), baseURL: 'http://www.a.com/X/' },
  ],
  empty: [],
  blankBase: [
    { id: UUID(30), baseURL: '' },
    { id: UUID(31), baseURL: 'https://real.com' },
  ],
};
const findCases = [
  ['plain', 'https://www.example.com/page'], ['plain', 'example.com'], ['plain', 'https://SHOP.example.com/x/'], ['plain', 'https://nope.net'],
  ['plain', 'https://example.com.evil.net/x'], ['plain', ''], ['plain', '   '], ['plain', 'www.'],
  ['pathScoped', 'https://example.com/en/shop/item'], ['pathScoped', 'https://example.com/en'], ['pathScoped', 'https://example.com/english'],
  ['pathScoped', 'https://example.com/sec/a'], ['pathScoped', 'https://example.com/security'], ['pathScoped', 'https://example.com'],
  ['pathScoped', 'https://www.example.com/Sec/'], ['pathScoped', 'example.com/en/shop'],
  ['equalLength', 'https://a.com/x/y'], ['equalLength', 'a.com/x'],
  ['empty', 'https://a.com'],
  ['blankBase', 'https://real.com/x'], ['blankBase', 'https://x.com'],
];

const normalize = normalizeCases.map((input) => ({
  input, expected: ui.normalizeBaseUrlForCompare(input),
}));
const canonical = canonicalCases.map((input) => ({ input, expected: ui.canonicalSiteBase(input) }));
const find = findCases.map(([list, input]) => {
  const found = ui.findMatchingSiteByUrl(input, siteLists[list]);
  return { sites: list, input, expectedSiteId: found?.id ?? null };
});

// The brand loop of utils/brandUtils.ts (buildBrandUrlSiteIndex + getResolvedSiteIds), run over
// the server's candidate order: baseUrl first, then the url values sorted by value (the order the
// UI leaves to the API, fixed here so the result is deterministic).
function uiBrandSiteIds(brand, sites) {
  const candidates = [];
  const primary = brand.baseUrl?.trim();
  if (primary) {
    candidates.push(primary);
  }
  [...brand.urls].sort().forEach((value) => {
    const trimmed = value?.trim();
    if (trimmed) {
      candidates.push(trimmed);
    }
  });
  const seen = new Set();
  const ids = new Set();
  candidates.forEach((value) => {
    const key = ui.canonicalSiteBase(value);
    const dedupeKey = key || value.toLowerCase();
    if (seen.has(dedupeKey)) {
      return;
    }
    seen.add(dedupeKey);
    const id = ui.findMatchingSiteByUrl(value, sites)?.id ?? null;
    if (id) {
      ids.add(id);
    }
  });
  return [...ids];
}
const brandCases = [
  {
    name: 'base url only', sites: 'plain', baseUrl: 'https://www.example.com', urls: [],
  },
  {
    name: 'base url plus urls on two sites', sites: 'plain', baseUrl: 'https://example.com', urls: ['https://shop.example.com/men', 'https://other.org/'],
  },
  {
    name: 'no url matches any site', sites: 'plain', baseUrl: 'https://unknown.net', urls: ['https://alsounknown.net/x'],
  },
  {
    name: 'no urls at all', sites: 'plain', baseUrl: null, urls: [],
  },
  {
    name: 'blank values are skipped', sites: 'plain', baseUrl: '  ', urls: ['', '   ', 'https://other.org'],
  },
  {
    name: 'origin dedupe keeps the first path (nba.com/knicks, nba.com/lakers)',
    sites: 'pathScoped',
    baseUrl: null,
    urls: ['https://example.com/en/shop', 'https://example.com/sec'],
  },
  {
    name: 'origin dedupe: base url and a sub path on the same origin',
    sites: 'pathScoped',
    baseUrl: 'https://example.com',
    urls: ['https://example.com/en'],
  },
  {
    name: 'longest path prefix wins', sites: 'pathScoped', baseUrl: 'https://example.com/en/shop/item', urls: [],
  },
  {
    name: 'exact beats prefix', sites: 'pathScoped', baseUrl: 'https://example.com/en', urls: [],
  },
  {
    name: 'equal-length prefix tie keeps the first site', sites: 'equalLength', baseUrl: 'https://a.com/x/y', urls: [],
  },
  {
    name: 'schemeless and uppercase candidates', sites: 'plain', baseUrl: 'WWW.EXAMPLE.COM', urls: ['SHOP.example.com'],
  },
  {
    name: 'duplicate candidate values collapse', sites: 'plain', baseUrl: 'https://other.org', urls: ['https://other.org', 'https://www.other.org/'],
  },
  {
    name: 'a candidate that normalizes to nothing is skipped', sites: 'plain', baseUrl: 'www.', urls: ['https://other.org'],
  },
  {
    name: 'zero sites', sites: 'empty', baseUrl: 'https://example.com', urls: ['https://a.com'],
  },
  {
    name: 'urls are sorted by value before matching', sites: 'plain', baseUrl: null, urls: ['https://shop.example.com', 'https://other.org', 'https://www.example.com'],
  },
];
const brands = brandCases.map((brandCase) => ({
  name: brandCase.name,
  sites: brandCase.sites,
  baseUrl: brandCase.baseUrl,
  urls: brandCase.urls,
  expectedSiteIds: uiBrandSiteIds(brandCase, siteLists[brandCase.sites]),
}));

writeFileSync(OUTPUT, `${JSON.stringify({
  generatedFrom: {
    repository: 'Adobe-AEM-Sites/project-elmo-ui',
    sha: SHA,
    files: ['src/utils/brandUtils.ts (normalizeBaseUrlForCompare, findMatchingSiteByUrl)', 'src/utils/urlParser.ts (parseUrlParts, composeBaseUrl, canonicalSiteBase)', 'src/utils/brandUtils.ts (buildBrandUrlSiteIndex, getResolvedSiteIds)'],
    note: 'Expected values were produced by running the UI functions themselves over these cases. Brand candidates are the base url, then the url values sorted by value (the server fixes the order the UI leaves to the API). Regenerate with generate-brand-sites-vectors.mjs in this directory when the UI matcher changes.',
  },
  siteLists,
  normalize,
  canonical,
  find,
  brands,
}, null, 2)}\n`);
