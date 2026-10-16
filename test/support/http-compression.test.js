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

import { promisify } from 'node:util';
import { gunzip, brotliDecompress } from 'node:zlib';
import { Request } from '@adobe/fetch';
import { compressResponse, createResponse, ok } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { expect } from 'chai';
import sinon from 'sinon';

const gunzipAsync = promisify(gunzip);
const brotliDecompressAsync = promisify(brotliDecompress);

describe('Shared HTTP response compression', () => {
  let sandbox;
  let context;
  beforeEach(() => {
    sandbox = sinon.createSandbox();
    context = { log: { debug: sandbox.stub(), error: sandbox.stub() } };
  });
  afterEach(() => {
    sandbox.restore();
  });

  it('compresses a complete large JSON report without sampling its lists', async () => {
    const report = {
      insights: Array.from({ length: 10000 }, (_, index) => ({
        id: `insight-${index}`, text: 'source-prescribed complete report '.repeat(20),
      })),
    };
    const payload = { report, rows: [] };
    expect(Buffer.byteLength(JSON.stringify(payload))).to.be.greaterThan(5_000_000);
    const handler = compressResponse(async () => ok(payload));
    const response = await handler(new Request('https://example.test/view', {
      headers: { 'accept-encoding': 'gzip' },
    }), context);
    expect(response.headers.get('content-encoding')).to.equal('gzip');
    expect(response.headers.get('vary')).to.include('Accept-Encoding');
    const compressed = Buffer.from(await response.arrayBuffer());
    const decoded = await gunzipAsync(compressed);
    expect(JSON.parse(decoded.toString())).to.deep.equal(payload);
    expect(compressed.length).to.be.lessThan(decoded.length);
  });

  it('uses Brotli negotiation for source-prescribed CSV while preserving all bytes', async () => {
    const rows = 'https://example.test/page,Preserved row\n'.repeat(1000);
    const csv = `${String.fromCharCode(0xfeff)}URL,Content\n${rows}`;
    const handler = compressResponse(async () => createResponse(csv, 200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="view.csv"',
    }));
    const response = await handler(new Request('https://example.test/view', {
      headers: { 'accept-encoding': 'gzip, br' },
    }), context);
    expect(response.headers.get('content-encoding')).to.equal('br');
    expect(response.headers.get('content-disposition')).to.include('view.csv');
    const decoded = await brotliDecompressAsync(Buffer.from(await response.arrayBuffer()));
    expect(decoded.toString()).to.equal(csv);
  });

  it('keeps the ordinary response when the client has not requested compression', async () => {
    const response = ok({ report: { text: 'complete '.repeat(1000) } });
    const handler = compressResponse(async () => response);
    const result = await handler(new Request('https://example.test/view'), context);
    expect(result).to.equal(response);
    expect(result.headers.has('content-encoding')).to.equal(false);
  });

  it('does not wrap already encoded responses a second time or transform empty exports', async () => {
    const encoded = createResponse('encoded', 200, { 'content-encoding': 'gzip' });
    const handler = compressResponse(async () => encoded);
    const request = new Request('https://example.test/view', { headers: { 'accept-encoding': 'br' } });
    expect(await handler(request, context)).to.equal(encoded);
    const empty = createResponse('', 204);
    expect(await compressResponse(async () => empty)(request, context)).to.equal(empty);
  });
});
