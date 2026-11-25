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

import { loadBundledSpec } from './_lib/openapi-loader.js';

const SEO_ROUTE = '/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/seo/{operation}';
const PT = '/v2/orgs/{spaceCatId}/serenity/position-tracking';
const WS = `${PT}/workspaces/{workspaceId}`;
const ORG_ROUTES = [`${PT}/workspaces`, `${PT}/locations`];
const WORKSPACE_ROUTES = [
  `${WS}/seo/{operation}`,
  `${WS}/projects`,
  `${WS}/projects/{projectId}/publish`,
  `${WS}/projects/{projectId}/targets`,
  `${WS}/projects/{projectId}/targets/{targetId}`,
  `${WS}/projects/{projectId}/targets/{targetId}/keywords`,
  `${WS}/projects/{projectId}/targets/{targetId}/competitors`,
];
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

/** `in:name` of every parameter that applies to an operation (path item plus operation). */
function parametersOf(pathItem, method) {
  return [...(pathItem.parameters ?? []), ...(pathItem[method].parameters ?? [])];
}

describe('Position Tracking OpenAPI contract', () => {
  let spec;

  before(() => {
    spec = loadBundledSpec();
  });

  it('declares every header and query parameter of the SEO operation on its own SEO route', () => {
    // The Position Tracking route references the SEO route's Parameter Objects by position:
    // this fails when a parameter is added, removed or reordered there without the same
    // change here (a prose reference does not give a generated client the parameters).
    // The SEO route's `workspaceId` query selector is the one exception: here the workspace
    // is a path parameter.
    const notPath = (p) => p.in !== 'path';
    const key = (p) => `${p.in}:${p.name}`;
    const seo = parametersOf(spec.paths[SEO_ROUTE], 'get').filter(notPath)
      .filter((p) => key(p) !== 'query:workspaceId');
    const pt = parametersOf(spec.paths[`${WS}/seo/{operation}`], 'get').filter(notPath);
    expect(pt.map(key).sort()).to.deep.equal(seo.map(key).sort());
    expect(new Set(pt.map(key)).size).to.equal(pt.length);
    expect(pt.map(key)).to.include.members([
      'query:startDate', 'query:endDate', 'query:projectId', 'query:targetId',
      'header:x-promise-token',
    ]);
    for (const parameter of pt) {
      const twin = seo.find((p) => key(p) === key(parameter));
      expect(parameter, key(parameter)).to.deep.equal(twin);
    }
  });

  it('documents the size-limit answers of the SEO operations on its own SEO route', () => {
    const responses = (route) => spec.paths[route].get.responses;
    expect(responses(`${WS}/seo/{operation}`)['413'])
      .to.deep.equal(responses(SEO_ROUTE)['413']);
  });

  it('scopes every route to the organization and, past the two org routes, to a workspace', () => {
    for (const route of [...ORG_ROUTES, ...WORKSPACE_ROUTES]) {
      const pathItem = spec.paths[route];
      expect(pathItem, route).to.be.an('object');
      for (const method of METHODS.filter((m) => pathItem[m])) {
        const names = parametersOf(pathItem, method).map((p) => `${p.in}:${p.name}`);
        expect(names, `${method} ${route}`).to.include.members([
          'path:spaceCatId', 'header:x-promise-token', 'header:x-promise-audience',
        ]);
        // Brands play no part: neither a brand in the path nor a workspace picked by query.
        expect(names, `${method} ${route}`).not.to.include.members(['path:brandId']);
        expect(names, `${method} ${route}`).not.to.include.members(['query:workspaceId']);
        expect(names.includes('path:workspaceId'), `${method} ${route}`)
          .to.equal(WORKSPACE_ROUTES.includes(route));
        expect(pathItem[method].responses, `${method} ${route}`).to.include.keys('401', '403');
      }
    }
  });

  it('lists the organization\'s workspaces and names the linked one', () => {
    const list = spec.paths[`${PT}/workspaces`].get.responses['200'].content['application/json'].schema;
    expect(list.required).to.deep.equal(['workspaces', 'linkedWorkspaceId']);
    expect(list.properties.linkedWorkspaceId.type).to.deep.equal(['string', 'null']);
    expect(list.properties.workspaces.items.properties)
      .to.have.keys('id', 'title', 'parentId', 'parentTitle', 'role');
  });

  it('allows keywords to be added without tags and documents the resumable create', () => {
    const keywords = spec.paths[`${WS}/projects/{projectId}/targets/{targetId}/keywords`].post
      .requestBody.content['application/json'].schema;
    expect(keywords.required).to.deep.equal(['keywords']);
    expect(keywords.properties.tagIds).not.to.have.property('minItems');

    // The delete takes ids: the list operation is where a caller gets them.
    const listed = spec.paths[`${WS}/projects/{projectId}/targets/{targetId}/keywords`].get
      .responses['200'].content['application/json'].schema;
    expect(listed.properties.keywords.items.required).to.deep.equal(['id', 'keyword']);

    const create = spec.paths[`${WS}/projects`].post;
    expect(create.requestBody.content['application/json'].schema.properties)
      .to.have.property('projectId');
    for (const status of ['502', '504']) {
      expect(create.responses[status].content['application/json'].schema.properties)
        .to.have.property('projectId');
    }
    const list = spec.paths[`${WS}/projects`].get.responses['200'].content['application/json'].schema;
    expect(list.required).to.include('truncated');
  });
});
