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
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';

use(sinonChai);

describe('imsUserId on chained generation jobs', () => {
  let producer;
  let asyncPromptGen;
  let support;

  before(async () => {
    producer = sinon.stub();
    asyncPromptGen = await esmock('../../../../src/support/serenity/async-prompt-gen.js', {
      '../../../../src/support/serenity/handlers/semrush-market-generation-job.js': {
        enqueueSemrushMarketGeneration: (...a) => producer(...a),
      },
      '../../../../src/support/brands-storage.js': {
        getBrandBaseSiteId: async () => 'site-1',
      },
    });
    support = await esmock('../../../../src/support/serenity/handlers/chained-market-job-support.js', {
      '../../../../src/support/serenity/async-prompt-gen.js': {
        isAsyncPromptGenEnabled: () => true,
        maybeEnqueueMarketGeneration: (...a) => asyncPromptGen.maybeEnqueueMarketGeneration(...a),
      },
    });
  });

  beforeEach(() => {
    producer.reset();
    producer.resolves({ enqueued: true, jobId: 'gen-1' });
  });

  const workerCtx = { params: {}, dataAccess: {} };
  const args = { enabled: true, generateRequested: true, producerParams: { brandId: 'b', siteId: 's' } };

  it('a worker-side generation enqueue carries the imsUserId from the chained job metadata', async () => {
    const { enqueue } = support.createTokenHandoff({ imsUserId: 'user-42' });

    await enqueue(workerCtx, args);

    expect(producer.firstCall.args[1].imsUserId).to.equal('user-42');
  });

  it('is null (fail closed) when the chained metadata carries none', async () => {
    const { enqueue } = support.createTokenHandoff({});

    await enqueue(workerCtx, args);

    expect(producer.firstCall.args[1].imsUserId).to.equal(null);
  });

  it('keeps resolving from the HTTP request authInfo, which wins over producer params', async () => {
    const httpCtx = {
      ...workerCtx,
      attributes: { authInfo: { getProfile: () => ({ user_id: 'http-user' }) } },
    };

    await asyncPromptGen.maybeEnqueueMarketGeneration(httpCtx, {
      ...args, producerParams: { ...args.producerParams, imsUserId: 'forwarded' },
    });

    expect(producer.firstCall.args[1].imsUserId).to.equal('http-user');
  });
});
