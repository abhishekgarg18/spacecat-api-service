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

/* eslint-disable max-len -- OpenAPI contract tests for the /serenity/seo/* endpoint */

import { expect } from 'chai';
import sinon from 'sinon';
import esmock from 'esmock';
import { forbidden, notFound } from '@adobe-aem-sites/spacecat-shared-http-utils';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';

import { ErrorWithStatusCode } from '../../src/support/utils.js';
import { ReportScopeError } from '../../src/support/serenity/project-workspace.js';
import { SEO_OPERATIONS } from '../../src/support/seo/operations/index.js';
import { PROMISE_TOKEN_REQUIRED_ERROR_CODE } from '../../src/utils/constants.js';

import { loadBundledSpec, operationsForTag } from './_lib/openapi-loader.js';
import { SEO_ELEMENT_IDS } from '../../src/support/seo/element-ids.js';
import {
  BRAND_ID, ENV, IMS_TOKEN, ORG_ID, PROJECT_EMPTY, PROJECT_FAVOURITE, TARGET_FOREIGN, WORKSPACE_ID,
  createFakeUpstream, dashboardTableRow, keywordRow, makeBrand, projectItem, table,
} from '../support/seo/seo-fixtures.js';

// The org's own workspace: a brand's sub-workspace that equals it is a misconfiguration, served as shared.
const ORG_WORKSPACE_ID = 'cccccccc-1111-4222-8333-444444444444';

const ROUTE = '/v2/orgs/{spaceCatId}/brands/{brandId}/serenity/seo/{operation}';
const DATES = 'startDate=2026-09-15&endDate=2026-10-13';
const NOW = Date.parse('2026-10-14T12:00:00Z');

const QUERIES = {
  filters: '',
  portfolio: DATES,
  'portfolio (trend)': `${DATES}&view=trend`,
  trends: `${DATES}&granularity=week`,
  'keyword-summary': DATES,
  'keyword-rankings': `${DATES}&compareDomain=competitor-a.com`,
  'landing-page-summary': DATES,
  'landing-pages': DATES,
  'traffic-potential': DATES,
  'traffic-potential (tag)': `${DATES}&groupBy=tag`,
};

function makeAjv() {
  const ajv = new Ajv({
    strict: false, allErrors: true, coerceTypes: false, useDefaults: false,
  });
  addFormats(ajv);
  return ajv;
}

describe('OpenAPI contract - /serenity/seo/{operation}', function specSuite() {
  this.timeout(30000);

  const spec = loadBundledSpec();
  const [op] = operationsForTag(spec, 'serenity-seo');
  let sandbox;
  let originalFetch;
  let controller;
  let access;
  let brandLookup;
  let tokenLookup;
  let postgrestClient;
  let v2Active;

  before(async () => {
    sandbox = sinon.createSandbox();
    const SeoController = (await esmock('../../src/controllers/seo.js', {
      '../../src/support/org-access.js': {
        authorizeOrgAccess: async () => access,
      },
      '../../src/support/brands-storage.js': { getBrandById: async (...args) => brandLookup(...args) },
      '../../src/support/utils.js': { resolveSemrushImsToken: async (...args) => tokenLookup(...args) },
      '../../src/support/serenity/serenity-active.js': {
        isSerenityV2ActiveForOrg: async () => v2Active,
      },
      '../../src/support/serenity/project-workspace.js': {
        resolveBrandReportScope: async () => {
          throw new ReportScopeError('workspaceSelectionRequired');
        },
      },
    })).default;
    controller = SeoController({}, { error: sinon.stub(), info: sinon.stub() }, ENV);
  });

  beforeEach(() => {
    v2Active = false;
    access = { organization: { getSemrushWorkspaceId: () => ORG_WORKSPACE_ID } };
    brandLookup = async () => makeBrand({ semrushSubWorkspaceId: WORKSPACE_ID });
    tokenLookup = async () => IMS_TOKEN;
    postgrestClient = { from: () => ({}) };
    originalFetch = globalThis.fetch;
    globalThis.fetch = createFakeUpstream().fetch;
    sandbox.useFakeTimers({ now: NOW, toFake: ['Date'] });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    sandbox.restore();
  });

  const call = (operation, query) => controller.getSeoOperation({
    params: { spaceCatId: ORG_ID, brandId: BRAND_ID, operation },
    request: { url: `https://api.example.com/seo/${operation}${query ? `?${query}` : ''}` },
    pathInfo: { headers: {} },
    dataAccess: { services: { postgrestClient } },
    invocation: { id: 'req-1' },
  });

  it('documents exactly one operation, on the SEO route, under its own tag', () => {
    expect(operationsForTag(spec, 'serenity-seo')).to.have.length(1);
    expect(op.method).to.equal('GET');
    expect(op.path).to.equal(ROUTE);
    expect(op.operation.tags).to.deep.equal(['serenity-seo']);
    expect(op.operation.security).to.deep.equal([{ session_token: [] }]);
  });

  it('documents the eight allowlisted operations and no others', () => {
    const operationParam = spec.paths[ROUTE].parameters.find((p) => p.name === 'operation');
    expect(operationParam.schema.enum).to.have.members([
      'filters', 'portfolio', 'trends', 'keyword-summary', 'keyword-rankings',
      'landing-page-summary', 'landing-pages', 'traffic-potential',
    ]);
    const envelope = op.responseSchema(200);
    expect(envelope.properties.operation.enum).to.deep.equal(operationParam.schema.enum);
  });

  // What each operation takes, derived from its own spec (the source `parseSeoQuery` reads), so a
  // parameter added to an operation without its documentation fails here.
  // [operation spec key, query parameters it enables]
  const PARAMS_OF_FLAG = [
    ['project', ['projectId']],
    ['target', ['targetId']],
    ['dates', ['startDate', 'endDate']],
    ['domain', ['domain']],
    ['compareDomain', ['compareDomain']],
    ['granularity', ['granularity']],
    ['metrics', ['metrics']],
    ['view', ['view']],
    ['groupBy', ['groupBy']],
    ['serpFeatures', ['serpFeatures']],
    ['tags', ['tags']],
    ['segment', ['segmentId']],
  ];
  const takenBy = (operationSpec) => {
    const taken = new Map();
    PARAMS_OF_FLAG.filter(([flag]) => operationSpec[flag]).forEach(([, names]) => {
      names.forEach((name) => taken.set(name, 'taken'));
    });
    if (operationSpec.intents) {
      taken.set('intents', operationSpec.intents === 'accept' ? 'taken' : 'rejected');
    }
    if (operationSpec.url) {
      taken.set('urlEquals', 'taken');
      taken.set('urlContains', operationSpec.url === 'both' ? 'taken' : 'rejected');
    }
    return taken;
  };

  it('documents every query parameter the operations read, and only those', () => {
    const documented = op.operation.parameters.filter((p) => p.in === 'query').map((p) => p.name);
    const read = new Set(Object.values(SEO_OPERATIONS).flatMap((operation) => [...takenBy(operation.spec).keys()]));
    expect(documented).to.have.members([...read]);
    ['metrics', 'serpFeatures', 'intents', 'tags'].forEach((name) => {
      const param = op.operation.parameters.find((p) => p.name === name);
      expect(param.schema.type, name).to.equal('array');
      expect(param.explode, name).to.equal(true);
    });
  });

  it('documents, in the parameter table, exactly the parameters each operation takes or rejects', () => {
    const rows = op.operation.description.split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('|'))
      .map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()));
    const header = rows.find((row) => row[0] === 'Parameter');
    const operations = header.slice(1);
    expect(operations).to.deep.equal(Object.keys(SEO_OPERATIONS));
    const paramRows = new Map(rows.filter((row) => /^`\w+`/.test(row[0]) && row.length === header.length)
      .map((row) => [row[0].replace(/`/g, '').split(',')[0].trim(), row.slice(1)]));
    const dates = paramRows.get('startDate');
    expect(dates, 'startDate and endDate share a row').to.not.equal(undefined);
    operations.forEach((operation, index) => {
      const taken = takenBy(SEO_OPERATIONS[operation].spec);
      const params = new Set([...taken.keys(), ...paramRows.keys()]);
      params.forEach((name) => {
        const cell = paramRows.get(name === 'endDate' ? 'startDate' : name)?.[index] ?? '';
        const how = taken.get(name);
        if (how === 'rejected') {
          expect(cell, `${operation} ${name}`).to.equal('rejected');
        } else if (how === 'taken') {
          expect(cell, `${operation} ${name}`).to.match(/^(optional|required|optional narrowing)$/);
        } else if (name !== 'endDate') {
          expect(cell, `${operation} ${name}`).to.equal('');
        }
      });
    });
  });

  it('documents the contract status codes', () => {
    expect(Object.keys(op.operation.responses)).to.include.members(['200', '400', '401', '403', '404', '413', '500', '502', '503', '504']);
  });

  it('documents every error code under the status that serves it', () => {
    const text = (status) => op.operation.responses[status].description;
    ['orgAccessDenied', 'seoAccessDenied'].forEach((code) => expect(text('403'), code).to.include(code));
    expect(text('403')).to.not.include('projectNotAllowed');
    ['unknownOperation', 'organizationNotFound', 'brandNotFound', 'projectNotAllowed', 'seoNotAvailable', 'seoProductNotEnabled', 'noDataInWindow']
      .forEach((code) => expect(text('404'), code).to.include(code));
    ['tooManyKeywords', 'tooManyRows', 'responseTooLarge'].forEach((code) => expect(text('413'), code).to.include(code));
    expect(op.operation.description).to.include('22 s budget');
    expect(op.operation.description).to.not.include('24 s');
  });

  it('documents the filters project shape: defaultTarget and targetsCount on every project, targets only on the addressed one', () => {
    const filters = op.responseSchema(200).properties.blocks.anyOf[0];
    const project = filters.properties.projects.items;
    expect(Object.keys(project.properties)).to.include.members(['targetsCount', 'defaultTarget', 'targets']);
    expect(project.properties.targets.type).to.deep.equal(['array', 'null']);
  });

  Object.entries(QUERIES).forEach(([label, query]) => {
    it(`a real ${label} response conforms to the documented envelope`, async () => {
      const operation = label.replace(/ \(.*\)$/, '');
      const response = await call(operation, query);
      expect(response.status).to.equal(200);
      const body = JSON.parse(await response.text());
      const validate = makeAjv().compile(op.responseSchema(200));
      expect(validate(body), JSON.stringify(validate.errors)).to.equal(true);
      expect(body.operation).to.equal(operation);

      // `blocks` is an anyOf over all eight shapes (every property optional), so also pin the
      // operation's own block schema, in the enum's order, and that no undocumented block leaks.
      const envelope = op.responseSchema(200);
      const blockSchema = envelope.properties.blocks.anyOf[envelope.properties.operation.enum.indexOf(operation)];
      const validateBlocks = makeAjv().compile(blockSchema);
      expect(validateBlocks(body.blocks), JSON.stringify(validateBlocks.errors)).to.equal(true);
      expect(Object.keys(blockSchema.properties)).to.include.members(Object.keys(body.blocks));
    });
  });

  it('a real partial response (a failed leg) still conforms', async () => {
    globalThis.fetch = createFakeUpstream({
      elements: { [SEO_ELEMENT_IDS.SOV_LINE]: { status: 500, body: { message: 'upstream failure' } } },
    }).fetch;
    const response = await call('trends', DATES);
    const body = JSON.parse(await response.text());
    expect(body.partial).to.equal(true);
    expect(body.blocks.series.shareOfVoice).to.equal(null);
    const validate = makeAjv().compile(op.responseSchema(200));
    expect(validate(body), JSON.stringify(validate.errors)).to.equal(true);
  });

  it('a real capped portfolio trend response (a shared workspace with more than 10 selectable projects) still conforms, with the projectsCapped note', async () => {
    access = { organization: { getSemrushWorkspaceId: () => WORKSPACE_ID } };
    brandLookup = async () => makeBrand();
    const projectItems = Array.from({ length: 12 }, (_, i) => projectItem(
      `10000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`,
      `Brand Market ${i}`,
      'example-bank.com',
    ));
    globalThis.fetch = createFakeUpstream({ projectItems }).fetch;
    const response = await call('portfolio', `${DATES}&view=trend`);
    expect(response.status).to.equal(200);
    const body = JSON.parse(await response.text());
    expect(body.partial).to.equal(true);
    expect(body.blocks.trend.traffic).to.not.equal(null);
    expect(body.errors).to.deep.equal([{
      block: 'trend.projects',
      code: 'projectsCapped',
      status: null,
      message: 'The trend covers only the first 10 projects of the brand; pass projectId to read the others',
    }]);
    const validate = makeAjv().compile(op.responseSchema(200));
    expect(validate(body), JSON.stringify(validate.errors)).to.equal(true);
  });

  it('a real capped portfolio snapshot response (a shared workspace with more than 10 selectable projects) still conforms, with one table call per project and the projectsCapped note', async () => {
    access = { organization: { getSemrushWorkspaceId: () => WORKSPACE_ID } };
    brandLookup = async () => makeBrand();
    const projectItems = Array.from({ length: 12 }, (_, i) => projectItem(
      `10000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`,
      `Brand Market ${i}`,
      'example-bank.com',
    ));
    const upstream = createFakeUpstream({
      projectItems,
      elements: {
        [SEO_ELEMENT_IDS.DASHBOARD_SOV_TABLE]: (requestBody) => table([dashboardTableRow({ project_id: requestBody.project_id })]),
      },
    });
    globalThis.fetch = upstream.fetch;
    const response = await call('portfolio', `${DATES}&metrics=shareOfVoice`);
    expect(response.status).to.equal(200);
    const body = JSON.parse(await response.text());
    const tableCalls = upstream.elementCalls().filter((c) => c.elementId === SEO_ELEMENT_IDS.DASHBOARD_SOV_TABLE);
    expect(tableCalls.map((c) => c.body.project_id)).to.have.members(projectItems.slice(0, 10).map((p) => p.id));
    expect(body.partial).to.equal(true);
    expect(body.blocks.snapshot.shareOfVoice).to.have.length(10);
    expect(body.errors).to.deep.equal([{
      block: 'snapshot.projects',
      code: 'projectsCapped',
      status: null,
      message: 'The snapshot covers only the first 10 projects of the brand; pass projectId to read the others',
    }]);
    const validate = makeAjv().compile(op.responseSchema(200));
    expect(validate(body), JSON.stringify(validate.errors)).to.equal(true);
  });

  it('documents that the server-side narrowing is the only brand boundary of a shared workspace, and what matchesBrand matches', () => {
    const text = op.operation.description.replace(/\s+/g, ' ');
    expect(text).to.include('the server-side narrowing is the only brand boundary');
    expect(text).to.include('can see every project of a shared workspace');
    expect(text).to.include('exact host match, not a suffix match');
    expect(text).to.include('blog.example.com');
    expect(text).to.include('fails closed');
    expect(text).to.include('projectsCapped');
    expect(text).to.include('applies only while the organization has no workspace of its own');
  });

  it('error bodies conform to the documented error schema, with the documented code and status', async () => {
    const huge = (rowKey) => table([{ [rowKey]: 'x'.repeat(9 * 1024 * 1024) }]);
    const upstreamWith = (elements) => {
      globalThis.fetch = createFakeUpstream({ elements }).fetch;
    };
    const cases = [
      // 400
      [400, 'invalidRequest', () => call('trends', 'startDate=2026-09-15')],
      [400, 'invalidRequest', () => call('keyword-rankings', `${DATES}&intents=commercial`)],
      [400, 'invalidRequest', () => call('trends', `${DATES}&intents=commercial`)],
      [400, 'invalidRequest', () => {
        tokenLookup = async () => {
          throw new ErrorWithStatusCode('Unknown promise audience: evil', 400);
        };
        return call('filters');
      }],
      [400, 'targetNotInProject', () => call('trends', `${DATES}&targetId=${TARGET_FOREIGN}`)],
      [400, 'unknownDomain', () => call('trends', `${DATES}&domain=nope.com`)],
      [400, 'unknownTag', () => call('trends', `${DATES}&tags=nope`)],
      [400, 'unknownSegment', () => call('trends', `${DATES}&segmentId=30000000-0000-4000-8000-0000000000ff`)],
      // 401
      [401, 'authenticationRequired', () => {
        tokenLookup = async () => {
          throw new ErrorWithStatusCode('Invalid or expired promise token', 401);
        };
        return call('filters');
      }],
      [401, PROMISE_TOKEN_REQUIRED_ERROR_CODE, () => {
        tokenLookup = async () => {
          const error = new ErrorWithStatusCode('IMS authentication required', 401);
          error.code = PROMISE_TOKEN_REQUIRED_ERROR_CODE;
          throw error;
        };
        return call('filters');
      }],
      // 403
      [403, 'orgAccessDenied', () => {
        access = { error: forbidden('User does not have access to this organization') };
        return call('filters');
      }],
      [403, 'seoAccessDenied', () => {
        globalThis.fetch = async () => ({
          ok: false, status: 401, text: async () => 'Unauthorized', headers: { get: () => null },
        });
        return call('trends', DATES);
      }],
      // 404
      [404, 'unknownOperation', () => call('dashboard', DATES)],
      [404, 'organizationNotFound', () => {
        access = { error: notFound('Organization not found') };
        return call('filters');
      }],
      [404, 'brandNotFound', () => {
        brandLookup = async () => null;
        return call('filters');
      }],
      [404, 'projectNotAllowed', () => call('trends', `${DATES}&projectId=${PROJECT_EMPTY}`)],
      [404, 'projectNotAllowed', () => {
        access = { organization: { getSemrushWorkspaceId: () => WORKSPACE_ID } };
        brandLookup = async () => makeBrand();
        return call('trends', `${DATES}&projectId=${PROJECT_FAVOURITE}`);
      }],
      [404, 'seoNotAvailable', () => {
        access = { organization: { getSemrushWorkspaceId: () => null } };
        brandLookup = async () => makeBrand();
        return call('filters');
      }],
      [404, 'seoNotAvailable', () => {
        access = { organization: { getSemrushWorkspaceId: () => WORKSPACE_ID } };
        brandLookup = async () => makeBrand({ semrushSubWorkspaceId: null, baseUrl: 'https://unrelated.test', urls: [] });
        return call('portfolio', DATES);
      }],
      [404, 'seoProductNotEnabled', () => {
        globalThis.fetch = async () => ({
          ok: false, status: 400, text: async () => JSON.stringify({ message: 'workspace not found for product' }), headers: { get: () => null },
        });
        return call('trends', DATES);
      }],
      [404, 'noDataInWindow', () => {
        upstreamWith({ [SEO_ELEMENT_IDS.KEYWORD_RANKINGS_TABLE]: { status: 404, body: { message: 'closest date not found' } } });
        return call('keyword-rankings', DATES);
      }],
      // 409
      [409, 'workspaceSelectionRequired', () => {
        v2Active = true;
        return call('filters');
      }],
      // 413
      [413, 'tooManyRows', () => {
        upstreamWith({ [SEO_ELEMENT_IDS.LANDING_PAGES_TABLE]: huge('url') });
        return call('landing-pages', DATES);
      }],
      [413, 'tooManyKeywords', () => {
        upstreamWith({ [SEO_ELEMENT_IDS.KEYWORD_RANKINGS_TABLE]: huge('keyword') });
        return call('keyword-rankings', DATES);
      }],
      [413, 'responseTooLarge', () => {
        const rows = Array.from({ length: 1000 }, (_, i) => keywordRow(`keyword ${i}`, { tags: 'x'.repeat(5400) }));
        upstreamWith({ [SEO_ELEMENT_IDS.KEYWORD_RANKINGS_TABLE]: table(rows) });
        return call('keyword-rankings', DATES);
      }],
      // 500
      [500, 'internalServerError', () => {
        brandLookup = async () => {
          throw new Error('connection string leaked here');
        };
        return call('filters');
      }],
      // 502
      [502, 'upstreamError', () => {
        upstreamWith({ [SEO_ELEMENT_IDS.KEYWORD_RANKINGS_TABLE]: { status: 500, body: { message: 'boom' } } });
        return call('keyword-rankings', DATES);
      }],
      [502, 'upstreamError', () => {
        globalThis.fetch = async () => {
          throw new TypeError('fetch failed');
        };
        return call('trends', DATES);
      }],
      // 503
      [503, 'configurationError', () => {
        postgrestClient = {};
        return call('filters');
      }],
      [503, 'configurationError', () => {
        tokenLookup = async () => {
          throw new ErrorWithStatusCode('IMS client is not configured', 500);
        };
        return call('filters');
      }],
      // 504
      [504, 'upstreamTimeout', () => {
        upstreamWith({ [SEO_ELEMENT_IDS.KEYWORD_RANKINGS_TABLE]: { status: 504, body: null } });
        return call('keyword-rankings', DATES);
      }],
    ];
    const validate = makeAjv().compile(op.responseSchema(400));
    const statuses = new Set();
    for (const [status, code, run] of cases) {
      v2Active = false;
      access = { organization: { getSemrushWorkspaceId: () => ORG_WORKSPACE_ID } };
      brandLookup = async () => makeBrand({ semrushSubWorkspaceId: WORKSPACE_ID });
      tokenLookup = async () => IMS_TOKEN;
      postgrestClient = { from: () => ({}) };
      globalThis.fetch = createFakeUpstream().fetch;
      // eslint-disable-next-line no-await-in-loop
      const response = await run();
      // eslint-disable-next-line no-await-in-loop
      const body = JSON.parse(await response.text());
      const label = `${status} ${code}`;
      expect(response.status, label).to.equal(status);
      expect(body.code, label).to.equal(code);
      expect(op.operation.responses[String(status)], label).to.not.equal(undefined);
      expect(validate(body), `${label} ${JSON.stringify(validate.errors)}`).to.equal(true);
      // Every error status the spec documents is exercised, and the code is named in its description
      // (the 400 and 401 descriptions name the family; the 500 and 502 name their single code).
      expect(op.operation.responses[String(status)].description, label).to.include(code);
      statuses.add(String(status));
    }
    const documentedErrors = Object.keys(op.operation.responses).filter((status) => status !== '200');
    expect([...statuses]).to.have.members(documentedErrors);
  });
});
