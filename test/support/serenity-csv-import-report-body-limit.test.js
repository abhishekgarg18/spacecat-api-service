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
import sinon from 'sinon';
import { serenityCsvImportReportBodyLimit } from '../../src/support/serenity-csv-import-report-body-limit.js';

describe('Serenity CSV import report body limit', () => {
  it('rejects a declared oversized body without invoking the parser', async () => {
    const next = sinon.stub();
    const handler = serenityCsvImportReportBodyLimit(next);
    const request = new Request('https://spacecat.test/v2/orgs/o/brands/b/serenity/prompts/import-reports', {
      method: 'POST',
      headers: { 'content-length': '4097', 'content-type': 'application/json' },
      body: '{}',
    });

    const response = await handler(request, {});

    expect(response.status).to.equal(413);
    expect(next).not.to.have.been.called;
  });

  it('checks actual UTF-8 bytes when content-length is absent', async () => {
    const next = sinon.stub().callsFake(async (request) => {
      expect(request.bodyUsed).to.equal(false);
      return new Response(null, { status: 202 });
    });
    const handler = serenityCsvImportReportBodyLimit(next);
    const body = JSON.stringify({ note: 'é'.repeat(2500) });
    const request = new Request('https://spacecat.test/v2/orgs/o/brands/b/serenity/prompts/import-reports', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });

    const response = await handler(request, {});

    expect(response.status).to.equal(413);
    expect(next).not.to.have.been.called;
  });

  it('leaves unrelated request bodies untouched', async () => {
    const next = sinon.stub().callsFake(async () => new Response(null, { status: 200 }));
    const handler = serenityCsvImportReportBodyLimit(next);
    const request = new Request('https://spacecat.test/v2/orgs/o/brands/b/serenity/prompts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompts: [] }),
    });

    const response = await handler(request, {});

    expect(response.status).to.equal(200);
    expect(next).to.have.been.calledOnce;
  });
});
