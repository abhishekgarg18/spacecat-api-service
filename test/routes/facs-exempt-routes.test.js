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

import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { expect } from 'chai';

import facsExemptRoutes from '../../src/routes/facs-exempt-routes.js';
import routeFacsCapabilities from '../../src/routes/facs-capabilities.js';

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function loadRegisteredRoutes() {
  // Strip comments so a commented-out route does not count as registered.
  const source = readFileSync(join(projectRoot, 'src/routes/index.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const re = /'((?:GET|HEAD|POST|PATCH|PUT|DELETE) \/[^']*)'/g;
  return new Set([...source.matchAll(re)].map((m) => m[1]));
}

describe('FACS exempt routes', () => {
  const entries = Object.entries(facsExemptRoutes);

  it('is a frozen map of products to frozen, unique route lists', () => {
    expect(facsExemptRoutes).to.be.an('object');
    expect(Object.isFrozen(facsExemptRoutes)).to.be.true;
    entries.forEach(([product, routes]) => {
      expect(routes, product).to.be.an('array');
      expect(Object.isFrozen(routes), product).to.be.true;
      expect(new Set(routes).size, product).to.equal(routes.length);
    });
  });

  it('keys products declared in facs-capabilities PRODUCTS_ROUTES', () => {
    entries.forEach(([product]) => {
      expect(routeFacsCapabilities.PRODUCTS_ROUTES, product).to.have.property(product);
    });
  });

  it('contains only explicit METHOD /path keys (no wildcards, a literal segment)', () => {
    entries.forEach(([, routes]) => routes.forEach((route) => {
      // Mirrors EXEMPT_ROUTE_PATTERN in spacecat-shared-http-utils facs-wrapper.js.
      expect(route).to.match(/^(GET|HEAD|POST|PUT|PATCH|DELETE) (?:\/(?:[A-Za-z0-9._~-]+|:[A-Za-z_]\w*))+$/);
      const segments = route.split(' ')[1].split('/').filter(Boolean);
      expect(segments.some((seg) => !seg.startsWith(':')), route).to.be.true;
    }));
  });

  it('only lists routes registered in src/routes/index.js', () => {
    const registered = loadRegisteredRoutes();
    entries.forEach(([, routes]) => routes.forEach((route) => {
      expect(registered.has(route), `${route} is not a registered route`).to.be.true;
    }));
  });

  it('only lists routes governed for that product in facs-capabilities', () => {
    entries.forEach(([product, routes]) => routes.forEach((route) => {
      expect(
        routeFacsCapabilities.PRODUCTS_ROUTES[product],
        `${route} is not in PRODUCTS_ROUTES.${product}`,
      ).to.have.property(route);
    }));
  });

  // Exact snapshot: any change to this authorization bypass list must update this
  // test and go through review.
  it('exempts exactly the Preflight job routes for ASO and LLMO (SITES-54086)', () => {
    const preflight = ['POST /preflight/jobs', 'GET /preflight/jobs/:jobId'];
    expect(facsExemptRoutes).to.deep.equal({ ASO: preflight, LLMO: preflight });
  });
});
