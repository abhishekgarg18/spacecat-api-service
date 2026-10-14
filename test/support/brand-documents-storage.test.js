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

import {
  MAX_DOCUMENT_BYTES,
  documentKey,
  getBrandDocument,
  isValidDocumentName,
  listBrandDocuments,
  putBrandDocument,
} from '../../src/support/brand-documents-storage.js';

use(chaiAsPromised);

const ORG_ID = '9033554c-de8a-44ac-a356-09b51af8cc28';
const BRAND_ID = 'a1111111-1111-4111-b111-111111111111';

function Cmd(input) {
  this.input = input;
}

describe('brand-documents-storage', () => {
  let send;
  let s3;

  beforeEach(() => {
    send = sinon.stub();
    s3 = {
      s3Client: { send },
      s3Bucket: 'test-bucket',
      ListObjectsV2Command: Cmd,
      GetObjectCommand: Cmd,
      PutObjectCommand: Cmd,
    };
  });

  it('validates document names', () => {
    expect(isValidDocumentName('goals')).to.equal(true);
    expect(isValidDocumentName('identity-2')).to.equal(true);
    expect(isValidDocumentName('a'.repeat(64))).to.equal(true);
    expect(isValidDocumentName('a'.repeat(65))).to.equal(false);
    expect(isValidDocumentName('-goals')).to.equal(false);
    expect(isValidDocumentName('goals.md')).to.equal(false);
    expect(isValidDocumentName('../x')).to.equal(false);
    expect(isValidDocumentName(undefined)).to.equal(false);
  });

  it('builds the org/brand-scoped key', () => {
    expect(documentKey(ORG_ID, BRAND_ID, 'goals'))
      .to.equal(`brand_documents/org_${ORG_ID}/brand_${BRAND_ID}/goals.md`);
    expect(documentKey(ORG_ID.toUpperCase(), BRAND_ID.toUpperCase(), 'goals'))
      .to.equal(documentKey(ORG_ID, BRAND_ID, 'goals'));
  });

  it('lists nothing for a brand without documents and skips foreign keys', async () => {
    send.resolves({});
    expect(await listBrandDocuments(s3, ORG_ID, BRAND_ID)).to.deep.equal([]);

    const prefix = `brand_documents/org_${ORG_ID}/brand_${BRAND_ID}/`;
    send.resolves({ Contents: [{ Key: `${prefix}notes.txt` }, { Key: `${prefix}nested/x.md` }] });
    expect(await listBrandDocuments(s3, ORG_ID, BRAND_ID)).to.deep.equal([]);
  });

  it('follows continuation tokens across truncated list pages', async () => {
    const prefix = `brand_documents/org_${ORG_ID}/brand_${BRAND_ID}/`;
    send.onFirstCall().resolves({
      Contents: [{ Key: `${prefix}goals.md` }],
      IsTruncated: true,
      NextContinuationToken: 'page-2',
    });
    send.onSecondCall().resolves({ Contents: [{ Key: `${prefix}identity.md` }], IsTruncated: false });

    const docs = await listBrandDocuments(s3, ORG_ID, BRAND_ID);

    expect(docs.map((d) => d.name)).to.deep.equal(['goals', 'identity']);
    expect(send.callCount).to.equal(2);
    expect(send.firstCall.args[0].input).to.not.have.property('ContinuationToken');
    expect(send.secondCall.args[0].input.ContinuationToken).to.equal('page-2');
  });

  it('returns null for a 404 without a NoSuchKey name', async () => {
    send.rejects(Object.assign(new Error('nf'), { $metadata: { httpStatusCode: 404 } }));
    expect(await getBrandDocument(s3, ORG_ID, BRAND_ID, 'goals')).to.equal(null);

    send.rejects(Object.assign(new Error('nf'), { name: 'NotFound' }));
    expect(await getBrandDocument(s3, ORG_ID, BRAND_ID, 'goals')).to.equal(null);
  });

  it('rethrows other read errors', async () => {
    send.rejects(new Error('AccessDenied'));
    await expect(getBrandDocument(s3, ORG_ID, BRAND_ID, 'goals')).to.be.rejectedWith('AccessDenied');
  });

  it('reads a document without metadata', async () => {
    send.resolves({ Body: { transformToString: sinon.stub().resolves('') } });
    expect(await getBrandDocument(s3, ORG_ID, BRAND_ID, 'goals')).to.deep.equal({
      name: 'goals', content: '', updatedAt: null, updatedBy: null,
    });
  });

  it('writes without SSE or metadata against a local endpoint and anonymous caller', async () => {
    send.resolves({});
    const doc = await putBrandDocument(s3, ORG_ID, BRAND_ID, 'goals', {
      content: '# Goals',
      updatedBy: null,
    }, { AWS_ENDPOINT_URL_S3: 'http://localhost:4566' });

    expect(doc).to.include({ name: 'goals', content: '# Goals', updatedBy: null });
    const { input } = send.firstCall.args[0];
    expect(input).to.not.have.property('ServerSideEncryption');
    expect(input).to.not.have.property('Metadata');
  });

  it('defaults env and rejects oversized content with a 400', async () => {
    send.resolves({});
    await putBrandDocument(s3, ORG_ID, BRAND_ID, 'goals', { content: 'x' });
    expect(send.firstCall.args[0].input.ServerSideEncryption).to.equal('AES256');

    const error = await putBrandDocument(s3, ORG_ID, BRAND_ID, 'goals', {
      content: 'é'.repeat(MAX_DOCUMENT_BYTES / 2 + 1),
    }).catch((e) => e);
    expect(error.status).to.equal(400);
    expect(send).to.have.been.calledOnce;
  });
});
