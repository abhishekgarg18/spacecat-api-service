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

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'chai';

import facsCapabilities from '../../src/routes/facs-capabilities.js';

/*
 * Route-inventory tripwire for org-scoped writes (LLMO-8808, LLMO-8797).
 *
 * Org membership (`hasAccess(org)`) is not a capability check: a view-only member passes it.
 * The FACS wrapper is flag-gated and bypasses non-enrolled orgs, so every org-scoped route
 * mapped to a write capability must also enforce one in its handler. This test statically
 * checks that the handler body calls a recognised capability gate. It is a tripwire, not a
 * proof: the controller tests prove each gate's behaviour.
 *
 * Do not add a route to EXEMPT_ROUTES to make this pass. Add a gate (usually
 * `requireOrgCapability`) instead. The list only shrinks: the test fails when an exempt
 * route gains a gate or disappears, so the entry must be removed in the same change.
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../..');
const read = (relativePath) => readFileSync(resolve(repoRoot, relativePath), 'utf8');

const SCOPE = /^[A-Z]+ \/(organizations\/:organizationId|projects\/:projectId|v2\/orgs\/:spaceCatId)(\/|$)/;

// `hasLlmoAdminCapability` is deliberately absent: it grants when the FACS marker is missing.
// `requireLlmoWrite: true` counts because serenity's `authorize()` maps it to
// `requireOrgCapability`.
const CAPABILITY_GATES = [
  'requireOrgCapability',
  'requireWorkspaceEdit',
  'hasOrgCapability',
  'hasLlmoCapabilityForSite',
  'hasFacsPermission',
  'hasS2SCapability',
  'authorizeWrite',
  'resolveManageAuthority',
  'callerHasFacsManageUsers',
];
const GATE_CALL = new RegExp(`(?<![\\w$])(?:${CAPABILITY_GATES.join('|')})\\(`);
const LLMO_WRITE_OPTION = /\brequireLlmoWrite:\s*true\b/;
const NEGATED_ADMIN_CHECK = /!\s*(?:[\w$]+\.)*hasAdminAccess\(\)/;
const MEMBERSHIP_CHECK = /(?<![\w$])hasAccess\(/;

/** Removes block and line comments so a gate named in a comment does not count. */
const stripComments = (source) => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:\\])\/\/.*$/gm, '$1');

/**
 * `hasAdminAccess()` is a capability gate only as the handler's negated admission check
 * (`if (!...hasAdminAccess()) return forbidden`). After an org-membership check (`hasAccess(`)
 * it guards a sub-field (e.g. a binding change) and leaves the write itself open to any member.
 */
function hasCapabilityGate(body) {
  if (GATE_CALL.test(body) || LLMO_WRITE_OPTION.test(body)) {
    return true;
  }
  const admin = NEGATED_ADMIN_CHECK.exec(body);
  const membership = MEMBERSHIP_CHECK.exec(body);
  return Boolean(admin) && (!membership || admin.index < membership.index);
}

// Accepted exceptions (LLMO-8877); the reason for each is its value.
const EXEMPT_ROUTES = {
  'POST /organizations/:organizationId/sites/:siteId/contact-sales-lead': 'site-scoped; enforced by the FACS wrapper via siteId while the flag is on',
  'POST /v2/orgs/:spaceCatId/brands/:brandId/prompts/check': 'read-only duplicate check; persists nothing',
};

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const identifierList = (text) => text.split(',')
  .map((part) => part.trim().replace(/\s*=.*$/, '')).filter(Boolean);

/**
 * Maps each getRouteHandlers() parameter in src/routes/index.js to its controller source file,
 * by zipping the parameters with the arguments src/index.js passes (their names can differ).
 */
function controllerFiles() {
  const indexSource = read('src/index.js');
  const routesSource = read('src/routes/index.js');
  const importPaths = {};
  const imports = /^import (\w+)(?:,\s*\{[^}]+\})? from '\.\/(controllers\/[^']+)';$/gm;
  for (const [, name, path] of indexSource.matchAll(imports)) {
    importPaths[name] = `src/${path}`;
  }
  const variableFiles = {};
  for (const [, variable, factory] of indexSource.matchAll(/const (\w+) = (?:new )?(\w+)\(/g)) {
    if (importPaths[factory]) {
      variableFiles[variable] = importPaths[factory];
    }
  }
  const args = identifierList(/getRouteHandlers\(([^)]*)\)/.exec(indexSource)[1]);
  const params = identifierList(/function getRouteHandlers\(([^)]*)\)/.exec(routesSource)[1]);
  const files = {};
  params.forEach((param, i) => {
    if (variableFiles[args[i]]) {
      files[param] = variableFiles[args[i]];
    }
  });
  return files;
}

/** Maps each `METHOD /path` key in src/routes/index.js to its controller variable and method. */
function routeHandlers() {
  const routesSource = read('src/routes/index.js');
  const handlers = {};
  for (const [, route, controller, method] of routesSource.matchAll(/'([A-Z]+ \/[^']+)':\s*(\w+)\.(\w+)/g)) {
    handlers[route] = { controller, method };
  }
  return handlers;
}

/**
 * Returns the source of the handler named `name`: from its declaration to the next
 * declaration at the same indentation. A handler built by a factory call
 * (`const x = makeHandler(...)`) resolves to the factory's body.
 */
function handlerBody(source, name, depth = 0) {
  const declaration = new RegExp(`\\n([ \\t]*)(?:const ${escapeRegExp(name)}\\s*=|(?:async )?function ${escapeRegExp(name)}\\s*\\()`);
  const match = declaration.exec(source);
  if (!match) {
    return null;
  }
  const start = match.index + 1;
  const next = new RegExp(`\\n${match[1]}(?:const|let|async function|function|return \\{)\\s`, 'g');
  next.lastIndex = start + match[0].length;
  const end = next.exec(source);
  const body = source.slice(start, end ? end.index : undefined);
  const factory = /^\s*const \w+\s*=\s*(?!async\b)(\w+)\(/.exec(body);
  if (factory && depth === 0) {
    return handlerBody(source, factory[1], depth + 1);
  }
  return body;
}

function inScopeWriteRoutes() {
  const routes = new Set();
  for (const map of Object.values(facsCapabilities.PRODUCTS_ROUTES)) {
    for (const [route, capability] of Object.entries(map)) {
      if (!/\/can_view(?:_workspace)?$/.test(capability) && SCOPE.test(route)) {
        routes.add(route);
      }
    }
  }
  return [...routes].sort();
}

/**
 * Returns the sorted capability literals a handler passes to `requireOrgCapability`, or null
 * when it passes none (e.g. a variable from a shared factory).
 */
function declaredCapabilities(body) {
  const call = /(?<![\w$])requireOrgCapability\(\{[\s\S]*?\bcapability:\s*(\[[^\]]*\]|'[^']*')/.exec(body);
  if (!call) {
    return null;
  }
  return [...call[1].matchAll(/'([^']+)'/g)].map(([, capability]) => capability).sort();
}

/** The capabilities the route map assigns a route, across every product. */
function mappedCapabilities(route) {
  return Object.values(facsCapabilities.PRODUCTS_ROUTES)
    .map((map) => map[route])
    .filter(Boolean)
    .sort();
}

function classify() {
  const files = controllerFiles();
  const handlers = routeHandlers();
  const sources = {};
  const unresolved = [];
  const ungated = [];
  const gated = [];
  const declared = {};
  const llmoWriteOption = {};
  for (const route of inScopeWriteRoutes()) {
    const handler = handlers[route];
    const file = handler && files[handler.controller];
    if (!file) {
      unresolved.push(route);
    } else {
      sources[file] ??= read(file);
      const body = handlerBody(sources[file], handler.method);
      if (!body) {
        unresolved.push(`${route} -> ${file}#${handler.method}`);
      } else if (hasCapabilityGate(stripComments(body))) {
        gated.push(route);
        const literal = declaredCapabilities(stripComments(body));
        if (literal) {
          declared[route] = literal;
        } else if (LLMO_WRITE_OPTION.test(stripComments(body))) {
          llmoWriteOption[route] = file;
        }
      } else {
        ungated.push(route);
      }
    }
  }
  return {
    unresolved, ungated, gated, declared, llmoWriteOption,
  };
}

describe('org-scoped write routes enforce a capability (LLMO-8808)', () => {
  let result;

  before(() => {
    result = classify();
  });

  it('covers the routes fixed by LLMO-8808 and LLMO-8797', () => {
    expect(result.gated).to.include.members([
      'PATCH /organizations/:organizationId',
      'PATCH /projects/:projectId',
      'POST /v2/orgs/:spaceCatId/categories',
      'POST /v2/orgs/:spaceCatId/topics',
      'POST /v2/orgs/:spaceCatId/brands',
      'PATCH /v2/orgs/:spaceCatId/brands/:brandId',
      'PATCH /v2/orgs/:spaceCatId/brands/:brandId/socials/status',
    ]);
  });

  it('covers the routes fixed by LLMO-8877', () => {
    expect(result.gated).to.include.members([
      'DELETE /organizations/:organizationId/trial-users/:trialUserId',
      'POST /v2/orgs/:spaceCatId/llmo/onboard-site',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/prompts',
      'PATCH /v2/orgs/:spaceCatId/brands/:brandId/prompts/:promptId',
      'DELETE /v2/orgs/:spaceCatId/brands/:brandId/prompts/:promptId',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/prompts/delete',
      'PUT /v2/orgs/:spaceCatId/brands/:brandId/documents/:name',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/activate',
      'POST /v2/orgs/:spaceCatId/brands/:brandId/serenity/tags',
    ]);
  });

  it('covers the knowledge base routes (LLMO-10196)', () => {
    expect(result.gated).to.include.members([
      'POST /v2/orgs/:spaceCatId/brands/:brandId/knowledge-base/domains',
      'DELETE /v2/orgs/:spaceCatId/brands/:brandId/knowledge-base/domains/:domain',
    ]);
  });

  // `requireLlmoWrite: true` is a gate only because serenity's `authorize()` turns it into
  // `requireOrgCapability(llmo/can_configure)`. Elsewhere it would be an unchecked option.
  it('accepts requireLlmoWrite only where authorize() maps it to llmo/can_configure', () => {
    const files = [...new Set(Object.values(result.llmoWriteOption))];
    expect(files).to.deep.equal(['src/controllers/serenity.js']);
    const authorize = handlerBody(read('src/controllers/serenity.js'), 'authorize');
    expect(stripComments(authorize)).to.match(
      /if \(requireLlmoWrite\) \{\s*const denied = await requireOrgCapability\(\{[\s\S]*?capability: 'llmo\/can_configure',/,
    );
    const drift = Object.keys(result.llmoWriteOption)
      .filter((route) => JSON.stringify(mappedCapabilities(route)) !== '["llmo/can_configure"]');
    expect(drift, 'these routes map to a capability authorize() does not check').to.deep.equal([]);
  });

  it('resolves every in-scope write route to a handler', () => {
    expect(result.unresolved, 'routes the guard cannot inspect').to.deep.equal([]);
  });

  it('finds a capability gate in every non-exempt handler', () => {
    const missing = result.ungated.filter((route) => !(route in EXEMPT_ROUTES));
    expect(missing, 'add requireOrgCapability (or another capability gate) to these handlers').to.deep.equal([]);
  });

  it('checks the same capabilities the route map assigns', () => {
    expect(Object.keys(result.declared)).to.not.be.empty;
    const drift = Object.entries(result.declared)
      .filter(([route, capabilities]) => (
        JSON.stringify(capabilities) !== JSON.stringify(mappedCapabilities(route))))
      .map(([route, capabilities]) => `${route}: handler ${capabilities} vs map ${mappedCapabilities(route)}`);
    expect(drift, 'align requireOrgCapability with src/routes/facs-capabilities.js').to.deep.equal([]);
  });

  it('keeps the exemption list shrink-only', () => {
    const stale = Object.keys(EXEMPT_ROUTES).filter((route) => !result.ungated.includes(route));
    expect(stale, 'remove these routes from EXEMPT_ROUTES: they are gated or gone').to.deep.equal([]);
  });
});
