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

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import {
  defaultMarketName,
  listLanguageCatalog,
  resolveLanguageId,
  resolveLocation,
  clearLanguageCache,
  clearTagCache,
  listProjectTagTree,
} from '../../../../src/support/serenity/handlers/markets.js';
import { SerenityTransportError } from '../../../../src/support/serenity/rest-transport.js';
import { ErrorWithStatusCode } from '../../../../src/support/utils.js';

use(chaiAsPromised);
use(sinonChai);

const WORKSPACE = 'workspace-1';

// Shared across the create-market tests below (MysticatBot review, LLMO-7421):
// a single flagged own-brand benchmark, satisfying the pre-publish invariant
// without each test re-declaring the same listBenchmarks resolve value.

function fakeLog() {
  return {
    info: sinon.stub(),
    warn: sinon.stub(),
    error: sinon.stub(),
  };
}

describe('handlers/markets.js — resolveLocation', () => {
  it('maps ISO-2 to (2000 + ISO numeric) for known countries', () => {
    const us = resolveLocation('US');
    expect(us.geoTargetId).to.equal(2840);
    expect(us.locationName).to.equal('United States');
  });

  it('returns null for unknown ISO codes', () => {
    expect(resolveLocation('XX')).to.equal(null);
  });

  it('returns null for empty input', () => {
    expect(resolveLocation('')).to.equal(null);
  });
});

describe('handlers/markets.js — defaultMarketName', () => {
  it('formats "<REGION>-<language>", matching the migration convention', () => {
    expect(defaultMarketName('us', 'en')).to.equal('US-en');
    expect(defaultMarketName('CH', 'DE')).to.equal('CH-de');
  });

  it('keeps a regional language subtag so same-language variants stay distinct', () => {
    expect(defaultMarketName('br', 'pt-br')).to.equal('BR-pt-br');
  });

  // The name reaches the customer in the Semrush navigation, so a half-formed
  // `-en` / `US-` must never be produced. Unreachable through either create
  // handler (both 400 first) — this pins the exported contract for any future
  // caller that skips that validation.
  it('throws rather than naming a market from a missing market or language', () => {
    expect(() => defaultMarketName(null, 'en')).to.throw(ErrorWithStatusCode)
      .with.property('status', 400);
    expect(() => defaultMarketName('us', '')).to.throw(ErrorWithStatusCode)
      .with.property('status', 400);
  });
});

// Important #8 from review: the language catalog cache (1h TTL) must
// cache across calls within TTL and refresh after TTL expires. A regression
// that resets expiresAt against a stale `now` would silently hit the
// upstream catalog on every request — observable in production as added
// latency but invisible to any existing test (the rest of the suite calls
// `clearLanguageCache()` in beforeEach, masking exactly this contract).

describe('handlers/markets.js — handleListTags / handleListModels', () => {
  beforeEach(() => clearTagCache());

  // Minor #6 from review: malformed languageCode must 400 (regex-validated
  // via normalizeLanguageCode) instead of silently lowercasing and
  // mismatching downstream. Lock for handleListTags.

  // Branch coverage: upstream listPromptsByTags returns a response with no
  // `items` field, and items lack a `tags` field — both defensive
  // Array.isArray fallbacks fire. To reach the second call we return a full
  // first page (200 items) so the short-page break doesn't fire.

  // Regression guard for fail-closed reads: when every one of the 50
  // pages we read comes back full (200 items), there's at least one more page
  // upstream we never saw and the tag set is incomplete. We surface this to
  // operators via a `warn` log so the symptom (missing tag in the UI) is
  // diagnosable from log search.

  // Nested-tree read: when the request carries a `parentId` query param, the
  // handler drills the standalone /aio/tags tree via listProjectTags(draft:true)
  // instead of the prompt-derived aggregation, surfacing childrenCount/path.

  it('listProjectTagTree fails closed when pagination repeats without progress', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      id: `tag-${i}`, name: `Tag ${i}`, parent_id: null, children_count: 0,
    }));
    const listProjectTags = sinon.stub().resolves({ page: 1, total: 5000, items: fullPage });
    const log = fakeLog();

    await expect(listProjectTagTree(
      { listProjectTags },
      WORKSPACE,
      'proj-tree',
      '',
      log,
    )).to.be.rejected.then((error) => {
      expect(error.status).to.equal(503);
      expect(error.code).to.equal('tagTreeReadIncomplete');
    });

    expect(listProjectTags.callCount).to.equal(2);
    expect(log.warn).to.have.been.calledOnceWith(
      'listProjectTagTree: incomplete tag level',
      sinon.match({
        semrushWorkspaceId: WORKSPACE,
        projectId: 'proj-tree',
        parentId: '',
        page: 2,
        reason: 'unexpectedPage',
      }),
    );
  });

  it('listProjectTagTree restarts an overlapping level once and discards the first sweep', async () => {
    const firstPage = (prefix) => Array.from({ length: 100 }, (_, i) => ({
      id: `${prefix}-${i}`, name: `Tag ${i}`, parent_id: null, children_count: 0,
    }));
    const fresh = firstPage('fresh');
    const listProjectTags = sinon.stub();
    listProjectTags.onCall(0).resolves({ page: 1, total: 101, items: firstPage('old') });
    listProjectTags.onCall(1).resolves({ page: 2, total: 101, items: [firstPage('old')[99]] });
    listProjectTags.onCall(2).resolves({ page: 1, total: 102, items: fresh });
    listProjectTags.onCall(3).resolves({
      page: 2, total: 102, items: [{ id: 'last-1' }, { id: 'last-2' }],
    });
    const onBeforePage = sinon.stub();
    const { signal } = new AbortController();
    const log = fakeLog();

    const result = await listProjectTagTree(
      { listProjectTags },
      WORKSPACE,
      'proj-tree',
      'parent',
      log,
      undefined,
      { onBeforePage, signal },
    );

    expect(result.complete).to.equal(true);
    expect(result.total).to.equal(102);
    expect(result.items.map((item) => item.id)).to.deep.equal([
      ...fresh.map((item) => item.id), 'last-1', 'last-2',
    ]);
    expect(listProjectTags.getCalls().map((call) => call.args[2].page)).to.deep.equal([1, 2, 1, 2]);
    expect(onBeforePage.callCount).to.equal(4);
    for (const call of listProjectTags.getCalls()) {
      expect(call.args[2]).to.include({ parentId: 'parent', draft: true, signal });
    }
    expect(log.warn).to.have.been.calledOnceWith(
      'listProjectTagTree: restarting overlapping tag level',
      sinon.match({
        page: 2, tagId: 'old-99', expectedTotal: 101, uniqueTags: 100,
      }),
    );
  });

  it('listProjectTagTree refuses a restart when overlap consumes the last budgeted page', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({ id: `tag-${i}` }));
    const listProjectTags = sinon.stub().callsFake((_ws, _project, options) => ({
      page: options.page, total: 101, items: fullPage,
    }));
    const log = fakeLog();

    await expect(listProjectTagTree({ listProjectTags }, WORKSPACE, 'proj-tree', '', log, undefined, { maxPages: 2 })).to.be.rejected.then((error) => {
      expect(error.status).to.equal(503);
      expect(error.code).to.equal('tagTreeReadIncomplete');
    });
    expect(listProjectTags).to.have.been.calledTwice;
    expect(log.warn).to.have.been.calledOnceWith(
      'listProjectTagTree: incomplete tag level',
      sinon.match({
        reason: 'repeatedTagId', pagesRead: 2, restarted: false, page: 2,
      }),
    );
  });

  it('listProjectTagTree does not recover overlap when the advertised total changes', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({ id: `tag-${i}` }));
    const listProjectTags = sinon.stub();
    listProjectTags.onCall(0).resolves({ page: 1, total: 101, items: fullPage });
    listProjectTags.onCall(1).resolves({ page: 2, total: 102, items: [fullPage[99]] });
    const log = fakeLog();

    await expect(listProjectTagTree({ listProjectTags }, WORKSPACE, 'proj-tree', '', log)).to.be.rejected.then((error) => {
      expect(error.status).to.equal(503);
      expect(error.code).to.equal('tagTreeReadIncomplete');
    });
    expect(listProjectTags).to.have.been.calledTwice;
    expect(log.warn).to.have.been.calledOnceWith(
      'listProjectTagTree: incomplete tag level',
      sinon.match({ reason: 'inconsistentTotal', restarted: false }),
    );
  });

  it('listProjectTagTree keeps the original page budget across an overlap restart', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({ id: `tag-${i}` }));
    const listProjectTags = sinon.stub().callsFake((_ws, _project, options) => ({
      page: options.page, total: 101, items: fullPage,
    }));

    await expect(listProjectTagTree({ listProjectTags }, WORKSPACE, 'proj-tree', '', fakeLog(), undefined, { maxPages: 3 })).to.be.rejected.then((error) => {
      expect(error.code).to.equal('tagTreeLimitExceeded');
    });
    expect(listProjectTags.getCalls().map((call) => call.args[2].page)).to.deep.equal([1, 2, 1]);
  });

  it('listProjectTagTree checks the caller deadline before restarting an overlapping level', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({ id: `tag-${i}` }));
    const listProjectTags = sinon.stub().callsFake((_ws, _project, options) => ({
      page: options.page, total: 101, items: fullPage,
    }));
    const deadlineError = new Error('deadline exceeded');
    const onBeforePage = sinon.stub();
    const log = fakeLog();
    onBeforePage.onCall(2).callsFake(() => {
      expect(log.warn).to.have.been.calledOnceWith(
        'listProjectTagTree: restarting overlapping tag level',
        sinon.match({ page: 2, pagesRead: 2 }),
      );
      throw deadlineError;
    });

    await expect(listProjectTagTree({ listProjectTags }, WORKSPACE, 'proj-tree', '', log, undefined, { onBeforePage })).to.be.rejectedWith('deadline exceeded');
    expect(listProjectTags).to.have.been.calledTwice;
    expect(onBeforePage).to.have.been.calledThrice;
  });

  it('listProjectTagTree does not retry duplicate IDs within a single page', async () => {
    const listProjectTags = sinon.stub().resolves({
      page: 1, total: 2, items: [{ id: 'duplicate' }, { id: 'duplicate' }],
    });

    const log = fakeLog();
    await expect(listProjectTagTree({ listProjectTags }, WORKSPACE, 'proj-tree', '', log)).to.be.rejected.then((error) => {
      expect(error.status).to.equal(503);
      expect(error.code).to.equal('tagTreeReadIncomplete');
    });
    expect(listProjectTags).to.have.been.calledOnce;
    expect(log.warn).to.have.been.calledOnceWith(
      'listProjectTagTree: incomplete tag level',
      sinon.match({ reason: 'repeatedTagId', restarted: false }),
    );
  });

  it('listProjectTagTree invokes onBeforePage before every page of the accumulate loop, '
    + 'stopping further pages once it throws', async () => {
    const fullPage = (page) => Array.from({ length: 100 }, (_, i) => ({
      id: `tag-p${page}-${i}`, name: `Tag ${page}-${i}`, parent_id: null, children_count: 0,
    }));
    const listProjectTags = sinon.stub().callsFake((_workspace, _project, options) => (
      Promise.resolve({ page: options.page, total: 500, items: fullPage(options.page) })
    ));
    let calls = 0;
    const onBeforePage = sinon.stub().callsFake(() => {
      calls += 1;
      if (calls === 3) {
        throw new Error('deadline exceeded');
      }
    });

    await expect(listProjectTagTree(
      { listProjectTags },
      WORKSPACE,
      'proj-tree',
      '',
      fakeLog(),
      undefined,
      { onBeforePage },
    )).to.be.rejectedWith('deadline exceeded');

    // onBeforePage fired for pages 1 and 2 (both allowed to proceed) and for the
    // would-be page 3, where it threw — so only 2 actual upstream page requests
    // went out, never a 3rd.
    expect(onBeforePage.callCount).to.equal(3);
    expect(listProjectTags.callCount).to.equal(2);
  });

  it('listProjectTagTree invokes onBeforePage once before the explicit single-page request', async () => {
    const listProjectTags = sinon.stub().resolves({
      page: 1,
      total: 1,
      items: [{
        id: 'tag-1', name: 'Tag 1', parent_id: null, children_count: 0,
      }],
    });
    const onBeforePage = sinon.stub();

    const result = await listProjectTagTree(
      { listProjectTags },
      WORKSPACE,
      'proj-tree',
      '',
      fakeLog(),
      undefined,
      {
        explicit: true, page: 1, limit: 10, onBeforePage,
      },
    );

    expect(result.items).to.have.length(1);
    expect(onBeforePage).to.have.been.calledOnce;
    expect(listProjectTags).to.have.been.calledOnce;
  });

  it('listProjectTagTree reports a caller-supplied page budget as limit exhaustion', async () => {
    const fullPage = (page) => Array.from({ length: 100 }, (_, i) => ({
      id: `tag-p${page}-${i}`, name: `Tag ${page}-${i}`, parent_id: null, children_count: 0,
    }));
    const listProjectTags = sinon.stub().callsFake((_workspace, _project, options) => (
      Promise.resolve({ page: options.page, total: 300, items: fullPage(options.page) })
    ));

    await expect(listProjectTagTree(
      { listProjectTags },
      WORKSPACE,
      'proj-tree',
      '',
      fakeLog(),
      undefined,
      { maxPages: 2 },
    )).to.be.rejected.then((error) => {
      expect(error.status).to.equal(503);
      expect(error.code).to.equal('tagTreeLimitExceeded');
      expect(error.details).to.deep.equal({ budget: 'pages', maximum: 2 });
    });

    expect(listProjectTags.callCount).to.equal(2);
  });

  // Minor #6 from review: lock the malformed-languageCode 400 contract.

  // Branch coverage: upstream listAiModels returns a response with no
  // `items` field → Array.isArray fallback to [] → loop exits cleanly.

  // Branch coverage: short page exits the pagination loop early — empty
  // first page should stop immediately without a second call.

  // Branch coverage: AI models pagination — the loop must continue when a
  // full page comes back and stop on a short page. With AI_MODELS_PAGE = 100,
  // returning exactly 100 on page 1 then 1 on page 2 exercises both branches.
});

describe('resolveLanguageId', () => {
  beforeEach(() => {
    clearLanguageCache();
  });

  // Regression test for the LLMO-7309 root cause: the old English-name-matching
  // approach collapsed zh-Hans/zh-Hant to the same "Chinese" name and could not
  // disambiguate them. Direct code resolution must keep them distinct.
  it('resolves zh-Hans, zh-Hant, and fil — the LLMO-7309 motivating regression scenarios', async () => {
    const transport = {
      listLanguages: sinon.stub().resolves({
        items: [
          { id: 'lang-zh-s', name: 'Chinese Simplified', code: 'zh-Hans' },
          { id: 'lang-zh-t', name: 'Chinese Traditional', code: 'zh-Hant' },
          { id: 'lang-fil', name: 'Filipino', code: 'fil' },
        ],
      }),
    };
    expect(await resolveLanguageId(transport, 'zh-hans')).to.equal('lang-zh-s');
    expect(await resolveLanguageId(transport, 'zh-hant')).to.equal('lang-zh-t');
    expect(await resolveLanguageId(transport, 'fil')).to.equal('lang-fil');
    // The bare primary subtag must NOT resolve when only script-qualified entries exist —
    // proves there is no `.split('-')[0]`-style fallback lurking anywhere in this path.
    expect(await resolveLanguageId(transport, 'zh')).to.equal(null);
  });

  it('returns null for a code not present in the catalog (no name-matching fallback)', async () => {
    const transport = {
      listLanguages: sinon.stub().resolves({ items: [{ id: 'lang-en', name: 'English', code: 'en' }] }),
    };
    expect(await resolveLanguageId(transport, 'xx')).to.equal(null);
  });

  it('returns null for a null/empty languageCode without ever calling the transport (early-return guard)', async () => {
    const transport = { listLanguages: sinon.stub().resolves({ items: [] }) };
    expect(await resolveLanguageId(transport, null)).to.equal(null);
    expect(await resolveLanguageId(transport, '')).to.equal(null);
    expect(transport.listLanguages).to.not.have.been.called;
  });
});

describe('listLanguageCatalog', () => {
  it('returns the Semrush language catalog, name-sorted, dropping nameless/codeless rows', async () => {
    const transport = {
      listLanguages: sinon.stub().resolves({
        items: [
          { id: 'l-fr', name: 'French', code: 'fr' },
          { id: 'l-en', name: 'English', code: 'en' },
          { id: 'l-bad' }, // no name/code → dropped
          { id: 'l-nocode', name: 'NoCode' }, // no code → dropped
        ],
      }),
    };
    const result = await listLanguageCatalog(transport);
    expect(result.items).to.deep.equal([
      { id: 'l-en', name: 'English', code: 'en' },
      { id: 'l-fr', name: 'French', code: 'fr' },
    ]);
  });

  it('warns when entries are dropped for missing code', async () => {
    const transport = {
      listLanguages: sinon.stub().resolves({
        items: [
          { id: 'l-en', name: 'English', code: 'en' },
          { id: 'l-nocode', name: 'NoCode' }, // no code → dropped, should warn
        ],
      }),
    };
    const log = fakeLog();
    await listLanguageCatalog(transport, log);
    expect(log.warn).to.have.been.calledWithMatch(
      'listLanguageCatalog: dropped entries missing code or id — upstream field shape may have changed',
      { droppedCount: 1 },
    );
  });

  it('does not warn when no entries are dropped', async () => {
    const transport = {
      listLanguages: sinon.stub().resolves({ items: [{ id: 'l-en', name: 'English', code: 'en' }] }),
    };
    const log = fakeLog();
    await listLanguageCatalog(transport, log);
    expect(log.warn).to.not.have.been.called;
  });

  it('tolerates a 404/405 catalog by returning an empty list', async () => {
    const transport = {
      listLanguages: sinon.stub().rejects(new SerenityTransportError(404, 'gone')),
    };
    expect(await listLanguageCatalog(transport)).to.deep.equal({ items: [] });
  });

  it('propagates a non-404/405 catalog error', async () => {
    const transport = {
      listLanguages: sinon.stub().rejects(new SerenityTransportError(500, 'boom')),
    };
    await expect(listLanguageCatalog(transport)).to.be.rejectedWith('boom');
  });
});

describe('handlers/markets.js — defensive branch coverage', () => {
  beforeEach(() => {
    clearLanguageCache();
    clearTagCache();
  });

  // Line 615: `...(logCtx || {})` — the `|| {}` else branch fires when logCtx
  // is undefined. listTagsForProject reaches this only when the truncation
  // ceiling is hit AND logCtx was not supplied.
  it('listTagsForProject returns partial data when logCtx is undefined and the read is incomplete', async () => {
    // Re-import so we can call listTagsForProject directly with logCtx omitted.
    const { listTagsForProject: ltp, clearTagCache: ctc } = await import(
      '../../../../src/support/serenity/handlers/markets.js'
    );
    ctc();
    // Return a full page (200 items) on every call so the loop hits TAG_PAGE_LIMIT
    // (50) without short-circuiting. This is the only path that reaches the
    // `...(logCtx || {})` spread in the truncation warn.
    const fullPage = Array.from({ length: 200 }, (_, i) => ({
      id: `p${i}`, name: `q${i}`, tags: [`tag-${i}`],
    }));
    const transport = {
      listPromptsByTags: sinon.stub().resolves({ items: fullPage }),
    };
    const log = fakeLog();
    // Call without logCtx (fourth arg omitted → undefined).
    const result = await ltp(
      transport,
      WORKSPACE,
      'proj-test',
      undefined,
      log,
    );
    expect(result.complete).to.equal(false);
    // The warn fired; no logCtx keys in the spread means the warn object
    // only has the five built-in keys (semrushWorkspaceId, projectId, …).
    expect(log.warn).to.have.been.calledOnce;
  });

  // listLanguageCatalog drops any entry with a blank or missing `id` entirely —
  // it never maps id to null and keeps the row, since such an entry could never
  // resolve at createProject time (see the `resolvable` filter in the handler).
  it('listLanguageCatalog drops entries with a missing or blank id — they can never resolve', async () => {
    const transport = {
      listLanguages: sinon.stub().resolves({
        items: [
          { name: 'English', code: 'en' }, // no id at all → dropped
          { id: '', name: 'French', code: 'fr' }, // blank id — hasText('') is false → dropped
          { id: 'l-de', name: 'German', code: 'de' }, // normal
        ],
      }),
    };
    const result = await listLanguageCatalog(transport);
    expect(result.items).to.deep.equal([{ id: 'l-de', name: 'German', code: 'de' }]);
  });

  it('warns when entries are dropped for missing id (not just missing code)', async () => {
    const transport = {
      listLanguages: sinon.stub().resolves({
        items: [
          { id: 'l-en', name: 'English', code: 'en' },
          { name: 'French', code: 'fr' }, // no id → dropped, should warn
        ],
      }),
    };
    const log = fakeLog();
    await listLanguageCatalog(transport, log);
    expect(log.warn).to.have.been.calledWithMatch(
      'listLanguageCatalog: dropped entries missing code or id — upstream field shape may have changed',
      { droppedCount: 1 },
    );
  });

  // Line 871: `const ctx = logCtx || {}` in syncModelsForProject — the `|| {}`
  // else branch fires when logCtx is undefined. handleUpdateModels always passes
  // a logCtx object, so we call syncModelsForProject directly to omit it.
  it('syncModelsForProject uses empty ctx when logCtx is undefined (no spread error)', async () => {
    const { syncModelsForProject: smp, clearTagCache: ctc } = await import(
      '../../../../src/support/serenity/handlers/markets.js'
    );
    ctc();
    // Need to trigger a real change (toAdd/toRemove non-empty) so the log
    // paths that spread `...ctx` are reached.
    const transport = {
      listAiModels: sinon.stub()
        .onFirstCall().resolves({ items: [] })
        .onSecondCall()
        .resolves({
          items: [{
            id: 'assign-1',
            model: { id: 'cat-x', key: 'key-x', name: null },
          }],
        }),
      addAiModel: sinon.stub().resolves({}),
      updateProject: sinon.stub().resolves(),
      publishProject: sinon.stub().resolves(),
    };
    const log = fakeLog();
    // logCtx omitted (undefined) — the `logCtx || {}` branch fires.
    const result = await smp(transport, WORKSPACE, 'proj-1', ['cat-x'], undefined, log);
    expect(result.items).to.have.length(1);
    expect(result.items[0].id).to.equal('cat-x');
    // info log fires with `...ctx` spread; no TypeError means || {} worked.
    expect(log.info).to.have.been.calledWithMatch('handleUpdateModels: sync complete');
  });
});
