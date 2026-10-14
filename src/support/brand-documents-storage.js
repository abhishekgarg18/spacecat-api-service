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

import { ErrorWithStatusCode } from './utils.js';

/**
 * Brand documents: free-form Markdown files scoped to one brand (e.g. `goals`, `identity`,
 * `audience` behind the Brand Management sections). Content lives only in S3; the brand link
 * is the key itself, so there is no DB row. The API treats content as opaque markdown — the
 * UI owns each document's structure.
 */

const PREFIX = 'brand_documents';
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_DOCUMENT_BYTES = 100 * 1024;
const UPDATED_BY_META = 'updated-by';

export function isValidDocumentName(name) {
  return typeof name === 'string' && NAME_RE.test(name);
}

// UUIDs are lowercased: validation and the Postgres lookups accept either case, but S3 keys
// are case-sensitive (same normalization as brand-claims).
function brandPrefix(organizationId, brandId) {
  return `${PREFIX}/org_${organizationId.toLowerCase()}/brand_${brandId.toLowerCase()}/`;
}

export function documentKey(organizationId, brandId, name) {
  return `${brandPrefix(organizationId, brandId)}${name}.md`;
}

function isNotFound(error) {
  return error?.name === 'NoSuchKey' || error?.name === 'NotFound'
    || error?.$metadata?.httpStatusCode === 404;
}

/**
 * @returns {Promise<Array<{ name: string, updatedAt: string|null }>>}
 */
export async function listBrandDocuments(s3, organizationId, brandId) {
  const prefix = brandPrefix(organizationId, brandId);
  // S3 returns at most 1000 keys per page; follow continuation tokens so the list is complete.
  const objects = [];
  let ContinuationToken;
  do {
    // eslint-disable-next-line no-await-in-loop
    const res = await s3.s3Client.send(new s3.ListObjectsV2Command({
      Bucket: s3.s3Bucket,
      Prefix: prefix,
      ...(ContinuationToken ? { ContinuationToken } : {}),
    }));
    objects.push(...(res.Contents || []));
    ContinuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return objects
    .map((obj) => ({
      name: obj.Key.slice(prefix.length).replace(/\.md$/, ''),
      updatedAt: obj.LastModified ? new Date(obj.LastModified).toISOString() : null,
    }))
    .filter((doc) => isValidDocumentName(doc.name));
}

/**
 * @returns {Promise<{ name: string, content: string, updatedAt: string|null,
 *   updatedBy: string|null }|null>} null when the document does not exist
 */
export async function getBrandDocument(s3, organizationId, brandId, name) {
  let res;
  try {
    res = await s3.s3Client.send(new s3.GetObjectCommand({
      Bucket: s3.s3Bucket,
      Key: documentKey(organizationId, brandId, name),
    }));
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }
  return {
    name,
    content: await res.Body.transformToString('utf-8'),
    updatedAt: res.LastModified ? new Date(res.LastModified).toISOString() : null,
    updatedBy: res.Metadata?.[UPDATED_BY_META] ?? null,
  };
}

/**
 * Creates the document if missing, otherwise overwrites it (last write wins).
 *
 * @param {object} params
 * @param {string} params.content - Markdown body
 * @param {string|null} params.updatedBy - Caller IMS user id
 * @param {object} env - Lambda env (local S3 endpoints skip SSE)
 * @returns {Promise<{ name: string, content: string, updatedAt: string,
 *   updatedBy: string|null }>}
 */
export async function putBrandDocument(s3, organizationId, brandId, name, {
  content,
  updatedBy,
}, env = {}) {
  if (typeof content !== 'string') {
    throw new ErrorWithStatusCode('content must be a string', 400);
  }
  if (Buffer.byteLength(content, 'utf-8') > MAX_DOCUMENT_BYTES) {
    throw new ErrorWithStatusCode(`content exceeds ${MAX_DOCUMENT_BYTES} bytes`, 400);
  }
  const encryption = env.AWS_ENDPOINT_URL_S3 ? {} : { ServerSideEncryption: 'AES256' };
  await s3.s3Client.send(new s3.PutObjectCommand({
    Bucket: s3.s3Bucket,
    Key: documentKey(organizationId, brandId, name),
    Body: content,
    ContentType: 'text/markdown; charset=utf-8',
    ...(updatedBy ? { Metadata: { [UPDATED_BY_META]: updatedBy } } : {}),
    ...encryption,
  }));
  return {
    name,
    content,
    updatedAt: new Date().toISOString(),
    updatedBy: updatedBy ?? null,
  };
}
