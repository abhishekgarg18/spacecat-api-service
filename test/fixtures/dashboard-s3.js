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

export default function makeFakeS3(pageSize = 1000) {
  const objects = new Map();
  const versions = new Map();
  let revision = 0;
  const command = (type) => function Command(params) {
    this.type = type;
    this.params = params;
  };
  return {
    objects,
    versions,
    GetObjectCommand: command('GET'),
    PutObjectCommand: command('PUT'),
    DeleteObjectCommand: command('DELETE'),
    ListObjectsV2Command: command('LIST'),
    s3Client: {
      async send({ type, params }) {
        const { Key: key } = params;
        if (type === 'PUT' || type === 'DELETE') {
          if ((params.IfMatch && versions.get(key) !== params.IfMatch)
            || (params.IfNoneMatch === '*' && objects.has(key))) {
            throw Object.assign(new Error('Precondition failed'), { name: 'PreconditionFailed' });
          }
        }
        if (type === 'PUT') {
          objects.set(key, params.Body);
          revision += 1;
          versions.set(key, `"${revision}"`);
          return { ETag: versions.get(key) };
        }
        if (type === 'DELETE') {
          objects.delete(key);
          versions.delete(key);
          return {};
        }
        if (type === 'GET') {
          if (!objects.has(key)) {
            throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
          }
          const body = objects.get(key);
          return { ETag: versions.get(key), Body: { transformToString: async () => body } };
        }
        if (type === 'LIST') {
          const keys = [...objects.keys()]
            .filter((candidate) => candidate.startsWith(params.Prefix));
          const offset = Number(params.ContinuationToken ?? 0);
          const end = offset + pageSize;
          return {
            Contents: keys.slice(offset, end).map((Key) => ({ Key })),
            IsTruncated: end < keys.length,
            NextContinuationToken: end < keys.length ? String(end) : undefined,
          };
        }
        throw new Error(`Unexpected command ${type}`);
      },
    },
  };
}
