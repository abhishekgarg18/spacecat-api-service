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
 * WP 1 "Markets become projects" (LLMO-9084): the CT-API contract is published before the
 * implementation (P3). These tests pin the contract itself — its operations, examples and the
 * "one addressing form, not both" rule — so Elmo's mocks and the implementation build against a
 * fixed shape. Response conformance of the real handlers (P3) is pinned in
 * test/controllers/serenity-projects.test.js.
 */

import { expect } from 'chai';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';

import { loadBundledSpec, operationsForTag } from './_lib/openapi-loader.js';
import { isSemrushProjectId } from '../../src/support/serenity/handlers/projects.js';

const BASE = '/v2/orgs/{spaceCatId}/brands/{brandId}/serenity';
const PROJECT = '6b0f3c2e-8d1a-4c7e-9a52-3f1d2e4c5b60';
const SEMRUSH_PROJECT_ID_PATTERN = '^[A-Za-z0-9_-]+$';
// Accepted and refused alike by the documented schema and by readProjectAddressing.
const PROJECT_ID_SAMPLES = [
  PROJECT, PROJECT.toUpperCase(), 'proj_us-en', 'x'.repeat(256), 'x'.repeat(257), '',
  `${PROJECT}"`, `${PROJECT},x`, `${PROJECT})`, `${PROJECT}\n`, ` ${PROJECT}`, `${PROJECT}.x`, 'é',
];
const ORG = '2f9d1c3b-6a4e-4b7d-8c1f-0e2d3c4b5a69';
const CALLER = 'A1B2C3D4E5F6@AdobeID';
const OPERATION = '3f6a2b1c-9d8e-4f7a-b6c5-d4e3f2a1b0c9';
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

function makeAjv() {
  const ajv = new Ajv({
    strict: false, allErrors: true, coerceTypes: false, useDefaults: false,
  });
  addFormats(ajv);
  return ajv;
}

function serenityOperations(spec) {
  return Object.entries(spec.paths)
    .filter(([path]) => path.startsWith(`${BASE}/`))
    .flatMap(([path, item]) => METHODS
      .filter((method) => item[method])
      .map((method) => ({
        path, method, item, operation: item[method],
      })));
}

// Every object schema under `node` that declares `semrushProjectId` together with the location
// pair, with the JSON path that reached it.
function addressingSchemas(node, where, found = []) {
  if (Array.isArray(node)) {
    node.forEach((child, i) => addressingSchemas(child, `${where}[${i}]`, found));
  } else if (node && typeof node === 'object') {
    const props = node.properties;
    if (props?.semrushProjectId && props.geoTargetId && props.languageCode) {
      found.push({ where, schema: node });
    }
    Object.entries(node).forEach(([key, child]) => addressingSchemas(child, `${where}.${key}`, found));
  }
  return found;
}

// The `oneOf` that chooses between the two addressing forms, wherever the schema keeps it.
function addressingOneOf(schema) {
  const candidates = [schema.oneOf, ...(schema.allOf ?? []).map((part) => part.oneOf)];
  return candidates.find((oneOf) => oneOf?.some((branch) => branch.required?.includes('semrushProjectId')));
}

describe('OpenAPI contract — /serenity/projects (WP 1)', () => {
  const spec = loadBundledSpec();
  const ajv = makeAjv();
  const ops = new Map(operationsForTag(spec, 'serenity-projects').map((op) => [op.operationId, op]));
  const allSerenityOps = serenityOperations(spec);
  const jsonBody = (path, method) => spec.paths[path][method].requestBody.content['application/json'];
  const jsonResponse = (operationId, status) => ops.get(operationId).operation.responses[status].content['application/json'];
  const expectExamplesValid = (media) => {
    const validate = ajv.compile(media.schema);
    expect(Object.keys(media.examples ?? {})).to.not.be.empty;
    Object.entries(media.examples).forEach(([name, { value }]) => {
      expect(validate(value), `${name}: ${JSON.stringify(validate.errors)}`).to.equal(true);
    });
  };

  it('documents the planned project operations under their own tag', () => {
    expect([...ops.keys()].sort()).to.deep.equal([
      'createSerenityProject', 'deleteSerenityProject', 'getSerenityProject',
      'getSerenityProjectGenerationJobStatus', 'listSerenityProjects',
      'reauthSerenityProjectGenerationJob', 'setSerenityDefaultProject', 'updateSerenityProject',
    ]);
    expect(Object.keys(spec.paths)).to.include.members([
      `${BASE}/projects`, `${BASE}/projects/{serenityProjectId}`, `${BASE}/default-project`,
      `${BASE}/projects/{serenityProjectId}/generation/jobs/{jobId}`,
      `${BASE}/projects/{serenityProjectId}/generation/jobs/{jobId}/reauth`,
    ]);
    // P3 serves E1-E5, E7 and E8; the default project (E6) ships with P8.
    const planned = ['setSerenityDefaultProject'];
    ops.forEach(({ operation }, operationId) => {
      if (planned.includes(operationId)) {
        expect(operation['x-implementation-status'], operationId).to.equal('planned');
        expect(operation.description, operationId).to.match(/^\*\*Not implemented yet\*\*/);
      } else {
        expect(operation['x-implementation-status'], operationId).to.equal('active');
        expect(operation.description, operationId).to.not.match(/Not implemented yet/);
        expect(operation.summary, operationId).to.not.match(/planned/);
      }
      expect(operation.responses, operationId).to.not.have.property('410');
    });
  });

  it('lists two projects on one location with the same name', () => {
    const response = jsonResponse('listSerenityProjects', '200');
    const { value } = response.examples.twoProjectsOneLocation;

    expectExamplesValid(response);
    const [first, second] = value.items;
    expect([first.geoTargetId, first.languageCode, first.name])
      .to.deep.equal([second.geoTargetId, second.languageCode, second.name]);
    expect(first.semrushProjectId).to.not.equal(second.semrushProjectId);
  });

  it('requires operationId on create and accepts the documented example', () => {
    const body = jsonBody(`${BASE}/projects`, 'post');
    const validate = ajv.compile(body.schema);
    const { value } = body.examples.withName;

    expectExamplesValid(body);
    const { operationId, ...withoutOperationId } = value;
    expect(operationId).to.be.a('string');
    expect(validate(withoutOperationId)).to.equal(false);
  });

  it('accepts exactly one of market or geoTargetId on create, with a null geoTargetId as absent (LLMO-10151)', () => {
    const body = jsonBody(`${BASE}/projects`, 'post');
    const validate = ajv.compile(body.schema);
    const { value: market } = body.examples.withName;
    const { value: subnational } = body.examples.subnational;

    expectExamplesValid(body);
    expect(validate({ ...market, geoTargetId: null })).to.equal(true);
    expect(validate({ ...market, geoTargetId: 21145 })).to.equal(false);
    expect(validate({ ...subnational, geoTargetId: null })).to.equal(false);
    expect(validate({ ...subnational, geoTargetId: 0 })).to.equal(false);
    expect(validate({ ...subnational, geoTargetId: 2 ** 53 })).to.equal(false);
    const { geoTargetId, ...neither } = subnational;
    expect(geoTargetId).to.equal(21145);
    expect(validate(neither)).to.equal(false);
  });

  it('accepts an optional workspaceId UUID on create and documents its refusals (W6)', () => {
    const body = jsonBody(`${BASE}/projects`, 'post');
    const validate = ajv.compile(body.schema);
    const { value } = body.examples.inWorkspace;

    expectExamplesValid(body);
    expect(value.workspaceId).to.be.a('string');
    expect(validate({ ...value, workspaceId: undefined })).to.equal(true);
    expect(validate({ ...value, workspaceId: 'team-workspace' })).to.equal(false);
    expect(validate({ ...value, workspaceId: null })).to.equal(false);

    const { responses } = ops.get('createSerenityProject').operation;
    expectExamplesValid(responses['400'].content['application/json']);
    expectExamplesValid(responses['403'].content['application/json']);
    expect(responses['400'].content['application/json'].examples.workspaceIdRequired.value.error)
      .to.equal('workspaceIdRequired');
    expect(responses['403'].content['application/json'].examples.workspaceEditForbidden.value.error)
      .to.equal('workspaceEditForbidden');
    expect(responses['409'].content['application/json'].examples.workspaceSelectionRequired.value.error)
      .to.equal('workspaceSelectionRequired');
    ['workspaceIdRequired', 'rootWorkspaceNotAllowed'].forEach((code) => {
      expect(responses['400'].description).to.include(`\`${code}\``);
    });
    expect(responses['404'].description).to.include('`workspaceNotAvailable`');
    expect(responses['409'].description).to.include('`workspaceSelectionRequired`');
    expect(responses['409'].description).to.include('`workspaceModelChanged`');
    expect(ops.get('listSerenityProjects').operation.description).to.include('semrushWorkspaceId');
    expect(responses['503'].description).to.include('`workspaceScopeUnavailable`');
  });

  it('returns a pollable UUID job ID when create starts prompt generation', () => {
    const response = jsonResponse('createSerenityProject', '201');
    expectExamplesValid(response);

    const validate = ajv.compile(response.schema);
    const { value } = response.examples.withPromptGeneration;
    const withKeyAsJobId = {
      ...value,
      promptGeneration: {
        ...value.promptGeneration,
        jobId: `serenity-generate-semrush-project:${ORG}:${value.brandId}:${CALLER}:${OPERATION}`,
      },
    };
    expect(validate(withKeyAsJobId)).to.equal(false);

    const poll = ops.get('getSerenityProjectGenerationJobStatus');
    const jobIdParam = spec.paths[poll.path].parameters.find((p) => p.name === 'jobId');
    expect(jobIdParam.schema.format).to.equal('uuid');
    expect(poll.operation.responses['200'].content['application/json'].schema)
      .to.deep.equal(spec.paths[`${BASE}/markets/generation/jobs/{jobId}`].get.responses['200'].content['application/json'].schema);
  });

  it('documents examples for the project detail, rename, 409 and 429 responses', () => {
    expectExamplesValid(jsonResponse('getSerenityProject', '200'));
    expectExamplesValid(ops.get('updateSerenityProject').operation.requestBody.content['application/json']);
    expectExamplesValid(jsonResponse('createSerenityProject', '409'));

    ['createSerenityProject', 'updateSerenityProject', 'deleteSerenityProject'].forEach((operationId) => {
      const response = ops.get(operationId).operation.responses['429'];
      expect(response.headers, operationId).to.have.property('Retry-After');
      expectExamplesValid(response.content['application/json']);
      expect(response.content['application/json'].examples.rateLimited.value.error).to.equal('rateLimited');
    });
  });

  it('answers the same projectNotFound body on every route that takes a project ID', () => {
    const withProject = [...ops.entries()]
      .filter(([, op]) => op.path.includes('{serenityProjectId}') || op.operationId === 'setSerenityDefaultProject');
    expect(withProject).to.have.length(6);
    withProject.forEach(([operationId, { operation }]) => {
      const response = operation.responses['404'].content['application/json'];
      expectExamplesValid(response);
      expect(response.examples.projectNotFound.value.error, operationId).to.equal('projectNotFound');
      expect(ajv.compile(response.schema)({ message: 'Brand not found' }), operationId).to.equal(true);
    });
  });

  it('sets or clears the default project with a project ID or null', () => {
    const body = jsonBody(`${BASE}/default-project`, 'put');
    const validate = ajv.compile(body.schema);

    expectExamplesValid(body);
    expect(validate({ semrushProjectId: PROJECT })).to.equal(true);
    expect(validate({ semrushProjectId: null })).to.equal(true);
    expect(validate({})).to.equal(false);
    expect(validate({ semrushProjectId: '' })).to.equal(false);
    expect(validate({ semrushProjectId: 'x'.repeat(257) })).to.equal(false);
  });

  it('accepts exactly one addressing form in every body that moves to project IDs', () => {
    const found = allSerenityOps.flatMap(({ path, method, operation }) => Object
      .entries(operation.requestBody?.content ?? {})
      .flatMap(([mediaType, media]) => addressingSchemas(media.schema, `${method} ${path} ${mediaType}`)));

    expect(found.map(({ where }) => where.split(' ').slice(0, 2).join(' '))).to.have.members([
      `post ${BASE}/prompts`, `post ${BASE}/prompts`, `post ${BASE}/prompts/finalize`,
      `patch ${BASE}/prompts/{semrushPromptId}`, `post ${BASE}/prompts/bulk-delete`,
      `post ${BASE}/prompts/bulk-tags`, `post ${BASE}/tags`, `patch ${BASE}/tags/{tagId}`,
      `put ${BASE}/models`,
    ]);
    found.forEach(({ where, schema }) => {
      const oneOf = addressingOneOf(schema);
      expect(oneOf, where).to.be.an('array');
      const validate = ajv.compile({ type: 'object', oneOf });
      const project = { semrushProjectId: PROJECT };
      const location = { geoTargetId: 2840, languageCode: 'en' };

      expect(validate(project), where).to.equal(true);
      expect(validate(location), where).to.equal(true);
      expect(validate({ ...project, ...location }), where).to.equal(false);
      expect(validate({ ...project, geoTargetId: 2840 }), where).to.equal(false);
      expect(validate({ ...project, languageCode: 'en' }), where).to.equal(false);
      expect(validate({ geoTargetId: 2840 }), where).to.equal(false);
      expect(validate({}), where).to.equal(false);
      expect(schema.properties.semrushProjectId.maxLength, where).to.equal(256);
      expect(schema.properties.semrushProjectId.pattern, where)
        .to.equal(SEMRUSH_PROJECT_ID_PATTERN);
      const id = ajv.compile(schema.properties.semrushProjectId);
      PROJECT_ID_SAMPLES.forEach((sample) => {
        expect(id(sample), `${where} ${JSON.stringify(sample)}`)
          .to.equal(isSemrushProjectId(sample));
      });
    });
  });

  it('refuses a full bulk-tags body that mixes the two forms', () => {
    const validate = ajv.compile(jsonBody(`${BASE}/prompts/bulk-tags`, 'post').schema);
    const base = { operation: 'assign', tagIds: ['t1'], promptIds: ['p1'] };

    expect(validate({ ...base, semrushProjectId: PROJECT })).to.equal(true);
    expect(validate({ ...base, geoTargetId: 2840, languageCode: 'en' })).to.equal(true);
    expect(validate({
      ...base, semrushProjectId: PROJECT, geoTargetId: 2840, languageCode: 'en',
    })).to.equal(false);
    expect(validate({ ...base, semrushProjectId: PROJECT, geoTargetId: 2840 })).to.equal(false);
    expect(validate({ ...base, semrushProjectId: PROJECT, languageCode: 'en' })).to.equal(false);
    expect(validate(base)).to.equal(false);
  });

  it('bounds the semrushProjectId query parameter on the routes that move to project IDs', () => {
    const withQuery = allSerenityOps.filter(({ item, operation }) => [
      ...(item.parameters ?? []), ...(operation.parameters ?? []),
    ].some((p) => p.in === 'query' && p.name === 'semrushProjectId'));

    expect(withQuery.map(({ method, path }) => `${method} ${path}`)).to.have.members([
      `get ${BASE}/prompts`, `get ${BASE}/tags`, `get ${BASE}/tags/search`,
      `delete ${BASE}/tags/{tagId}`, `get ${BASE}/tags/{tagId}/impact`, `get ${BASE}/models`,
    ]);
    withQuery.forEach(({ method, path, operation }) => {
      const param = operation.parameters.find((p) => p.name === 'semrushProjectId');
      expect(param.schema, `${method} ${path}`).to.include({
        minLength: 1, maxLength: 256, pattern: SEMRUSH_PROJECT_ID_PATTERN,
      });
      const id = ajv.compile(param.schema);
      PROJECT_ID_SAMPLES.forEach((sample) => {
        expect(id(sample), `${method} ${path} ${JSON.stringify(sample)}`)
          .to.equal(isSemrushProjectId(sample));
      });
    });
  });

  it('keeps the location pair optional where semrushProjectId is the alternative', () => {
    const withQuery = allSerenityOps.filter(({ operation }) => (operation.parameters ?? [])
      .some((p) => p.in === 'query' && p.name === 'semrushProjectId'));

    expect(withQuery).to.have.length(6);
    withQuery.forEach(({ method, path, operation }) => {
      ['geoTargetId', 'languageCode'].forEach((name) => {
        const param = operation.parameters.find((p) => p.in === 'query' && p.name === name);
        expect(param, `${method} ${path} ${name}`).to.exist;
        expect(param.required, `${method} ${path} ${name}`).to.not.equal(true);
      });
    });
  });

  it('answers one 404 for an unknown or foreign job on the project job routes', () => {
    const poll = ops.get('getSerenityProjectGenerationJobStatus').operation;
    const reauth = ops.get('reauthSerenityProjectGenerationJob').operation;

    expect(poll.responses['404']).to.deep.equal(reauth.responses['404']);
    const notFound = poll.responses['404'];
    expect(notFound.description).to.match(/unknown job and a job whose stored organization, brand or\s+project differs from the path get one and the same 404/);
    expect(notFound.description).to.match(/changes nothing/);
    const media = notFound.content['application/json'];
    expectExamplesValid(media);
    expect(ajv.compile(media.schema)({ message: 'Job not found' })).to.equal(true);
    [poll, reauth].forEach((operation) => {
      expect(operation.description).to.match(/stored organization, brand and project must equal/);
    });
    expect(poll.description).to.match(/Any caller allowed on the brand may poll the job/);
  });

  it('documents the 403 for a re-authorization by another user', () => {
    const forbidden = ops.get('reauthSerenityProjectGenerationJob').operation.responses['403'];

    expect(forbidden.description).to.match(/not the IMS user who started the job/);
    expectExamplesValid(forbidden.content['application/json']);
    const reauthPath = spec.paths[`${BASE}/projects/{serenityProjectId}/generation/jobs/{jobId}/reauth`];
    expect(reauthPath.parameters.find((p) => p.name === 'jobId').schema.format).to.equal('uuid');
    expect(reauthPath.post.responses['202'].content['application/json'].schema)
      .to.deep.equal(spec.paths[`${BASE}/markets/generation/jobs/{jobId}/reauth`].post.responses['202'].content['application/json'].schema);
  });

  it('refuses every location-addressed route for serenity_v2 organizations with one documented error', () => {
    const locationAddressed = allSerenityOps.filter(({ path, item, operation }) => path.startsWith(`${BASE}/markets`)
      || [...(item.parameters ?? []), ...(operation.parameters ?? [])].some((p) => p.name === 'semrushProjectId')
      || Object.values(operation.requestBody?.content ?? {})
        .some((media) => addressingSchemas(media.schema, '').length > 0));

    expect(locationAddressed.length).to.be.greaterThan(20);
    const withGone = allSerenityOps.filter(({ operation }) => operation.responses['410']);
    expect(withGone.map(({ method, path }) => `${method} ${path}`))
      .to.have.members(locationAddressed.map(({ method, path }) => `${method} ${path}`));

    locationAddressed.forEach(({ method, path, operation }) => {
      const deprecated = operation.responses['410'].content['application/json'];
      const validate = ajv.compile(deprecated.schema);
      const { value } = deprecated.examples.locationRouteDeprecated;

      expect(validate(value), `${method} ${path}: ${JSON.stringify(validate.errors)}`).to.equal(true);
      expect(value.details.replacement).to.equal(`${BASE}/projects`);
      expect(validate({ error: 'locationRouteDeprecated', message: 'x' })).to.equal(false);
    });
  });

  describe('§3.5 project-ID form of the prompt, tag and model routes (active)', () => {
    const addressed = () => allSerenityOps.filter(({ item, operation }) => !operation.tags?.includes('serenity-projects')
      && ([...(item.parameters ?? []), ...(operation.parameters ?? [])].some((p) => p.name === 'semrushProjectId')
        || Object.values(operation.requestBody?.content ?? {})
          .some((media) => addressingSchemas(media.schema, '').length > 0)));
    const descriptions = (node, out = []) => {
      if (Array.isArray(node)) {
        node.forEach((child) => descriptions(child, out));
      } else if (node && typeof node === 'object') {
        if (typeof node.description === 'string') {
          out.push(node.description);
        }
        Object.values(node).forEach((child) => descriptions(child, out));
      }
      return out;
    };

    it('covers every §3.5 route and no longer marks the semrushProjectId form as planned', () => {
      expect(addressed().map(({ operation }) => operation.operationId)).to.have.members([
        'listSerenityPrompts', 'createSerenityPrompts', 'finalizeSerenityPrompts', 'updateSerenityPrompt',
        'bulkDeleteSerenityPrompts', 'bulkTagSerenityPrompts', 'listSerenityTags', 'searchSerenityTags',
        'createSerenityTag', 'updateSerenityTag', 'deleteSerenityTag', 'getSerenityTagImpact',
        'listSerenityModels', 'updateSerenityModels',
      ]);
      addressed().forEach(({ operation }) => {
        descriptions(operation).filter((text) => text.includes('semrushProjectId')).forEach((text) => {
          expect(text, operation.operationId).to.not.match(/not accepted yet|until P3 ships|Planned \(WP 1/);
        });
      });
    });

    it('documents the 400, 404 and 410 answers the routes return', () => {
      addressed().forEach(({ operation }) => {
        ['400', '404', '410'].forEach((status) => {
          expect(operation.responses[status], `${operation.operationId} ${status}`).to.exist;
        });
      });
    });

    it('accepts the documented tooManyTargetProjects body on the multi-project writes', () => {
      ['createSerenityPrompts', 'finalizeSerenityPrompts', 'bulkDeleteSerenityPrompts'].forEach((operationId) => {
        const { operation } = addressed().find((op) => op.operation.operationId === operationId);
        const media = operation.responses['400'].content['application/json'];
        const validate = ajv.compile(media.schema);
        const tooMany = { error: 'tooManyTargetProjects', message: 'A request may target at most 50 projects' };
        expect(validate(tooMany), `${operationId}: ${JSON.stringify(validate.errors)}`).to.equal(true);
      });
    });
  });
});
