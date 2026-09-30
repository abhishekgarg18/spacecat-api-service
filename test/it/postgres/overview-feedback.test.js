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

import { createServer, request as proxyRequest } from 'node:http';
import { ctx } from './harness.js';
import { resetPostgres } from './seed.js';
import overviewFeedbackTests from '../shared/tests/overview-feedback.js';

async function withMarkerWriteFailure(key, action) {
  const endpoint = process.env.AWS_ENDPOINT_URL_S3;
  let failures = 0;
  const proxy = createServer((incoming, outgoing) => {
    if (incoming.method === 'PUT' && incoming.url.split('?')[0].endsWith(key) && failures === 0) {
      failures += 1;
      incoming.resume();
      outgoing.writeHead(403, { 'content-type': 'application/xml' });
      outgoing.end('<Error><Code>AccessDenied</Code><Message>Injected marker failure</Message></Error>');
      return;
    }
    const forwarded = proxyRequest(new URL(incoming.url, endpoint), {
      method: incoming.method,
      headers: incoming.headers,
    }, (response) => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    forwarded.on('error', (error) => outgoing.destroy(error));
    incoming.pipe(forwarded);
  });
  await new Promise((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolve);
  });
  process.env.AWS_ENDPOINT_URL_S3 = `http://127.0.0.1:${proxy.address().port}`;
  try {
    await action();
    if (failures !== 1) {
      throw new Error(`Expected one real S3 transport failure, observed ${failures}`);
    }
  } finally {
    process.env.AWS_ENDPOINT_URL_S3 = endpoint;
    proxy.closeAllConnections();
    await new Promise((resolve, reject) => {
      proxy.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

overviewFeedbackTests(() => ctx.httpClient, resetPostgres, { withMarkerWriteFailure });
