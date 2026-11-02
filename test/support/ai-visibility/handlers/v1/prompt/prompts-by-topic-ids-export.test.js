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
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import {
  COUNTRY_ENUM,
  LLM_ENUM,
  ORDER_DIRECTION_ENUM,
} from '@quazar/ai-seo-ts/common/types_pb.js';
import {
  EXPORT_FILE_FORMAT_ENUM,
  ExportResponseSchema,
} from '@quazar/ai-seo-ts/v2/common/messages_pb.js';
import { PROMPTS_BY_TOPIC_IDS_REQUEST_ORDER_BY_ENUM } from '@quazar/ai-seo-ts/v2/prompt/enums_pb.js';
import { handlePromptsByTopicIdsExport } from '../../../../../../src/support/ai-visibility/handlers/v1/prompt/prompts-by-topic-ids-export.js';

function sp(query) {
  return new URLSearchParams(query);
}

const TOPIC_A = '18433786061704967195';
const TOPIC_B = '8332751041876657292';

describe('AI Visibility – v1 prompts-by-topic-ids-export (LLMO-6110)', () => {
  let sandbox;
  let clients;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    clients = {
      promptClient: {
        promptsByTopicIDsExport: sandbox.stub().resolves(create(ExportResponseSchema, {
          fileContent: new TextEncoder().encode('prompt,llm\nfoo,chatgpt\n'),
          fileName: 'prompts_by_topic_ids__us.csv',
          contentType: 'text/csv',
        })),
      },
    };
  });

  afterEach(() => sandbox.restore());

  it('builds a CSV export request for every repeated topicIds value', async () => {
    const result = await handlePromptsByTopicIdsExport(
      sp(`topicIds=${TOPIC_A}&topicIds=${TOPIC_B}&limit=2500&offset=5000`),
      clients,
    );

    expect(result.status).to.equal(200);
    expect(result.body).to.include({
      fileName: 'prompts_by_topic_ids__us.csv',
      contentType: 'text/csv',
    });
    expect(Buffer.from(result.body.fileContent, 'base64').toString('utf8'))
      .to.equal('prompt,llm\nfoo,chatgpt\n');

    const exportRequest = clients.promptClient.promptsByTopicIDsExport.firstCall.args[0];
    expect(exportRequest.format).to.equal(EXPORT_FILE_FORMAT_ENUM.CSV);
    expect(exportRequest.request.topicIds.map(String)).to.deep.equal([TOPIC_A, TOPIC_B]);
    expect(exportRequest.request.country).to.equal(COUNTRY_ENUM.US);
    expect(exportRequest.request.llm).to.equal(LLM_ENUM.ALL);
    expect(exportRequest.request.order.by)
      .to.equal(PROMPTS_BY_TOPIC_IDS_REQUEST_ORDER_BY_ENUM.MENTIONED_BRANDS_COUNT);
    expect(exportRequest.request.order.direction).to.equal(ORDER_DIRECTION_ENUM.DESC);
    expect(exportRequest.request.range).to.include({ limit: 2500, offset: 5000 });
  });

  it('forwards an explicit sort', async () => {
    await handlePromptsByTopicIdsExport(
      sp(`topicIds=${TOPIC_A}&sortBy=PROMPT&sortDirection=ASC`),
      clients,
    );

    const { order } = clients.promptClient.promptsByTopicIDsExport.firstCall.args[0].request;
    expect(order.by).to.equal(PROMPTS_BY_TOPIC_IDS_REQUEST_ORDER_BY_ENUM.PROMPT);
    expect(order.direction).to.equal(ORDER_DIRECTION_ENUM.ASC);
  });

  it('returns 400 when no topicIds are given, ignoring the singular topicId param', async () => {
    const result = await handlePromptsByTopicIdsExport(sp(`topicId=${TOPIC_A}`), clients);

    expect(result.status).to.equal(400);
    expect(result.body).to.deep.equal({ error: 'invalid_request', message: 'topicIds is required' });
    expect(clients.promptClient.promptsByTopicIDsExport).to.not.have.been.called;
  });

  it('returns 400 for a non-numeric topic id', async () => {
    const result = await handlePromptsByTopicIdsExport(sp('topicIds=abc'), clients);

    expect(result.status).to.equal(400);
    expect(result.body.error).to.equal('invalid_topic_ids');
    expect(clients.promptClient.promptsByTopicIDsExport).to.not.have.been.called;
  });

  it('returns 400 for more than 50 topic ids', async () => {
    const query = Array.from({ length: 51 }, (_, i) => `topicIds=${i + 1}`).join('&');
    const result = await handlePromptsByTopicIdsExport(sp(query), clients);

    expect(result.status).to.equal(400);
    expect(result.body.error).to.equal('topic_ids_limit_exceeded');
    expect(clients.promptClient.promptsByTopicIDsExport).to.not.have.been.called;
  });

  it('returns 400 when the request cannot be built', async () => {
    // Range.offset is a uint32 in the proto, so this value cannot be encoded.
    const result = await handlePromptsByTopicIdsExport(
      sp(`topicIds=${TOPIC_A}&offset=99999999999`),
      clients,
    );

    expect(result.status).to.equal(400);
    expect(result.body.error).to.equal('invalid_request');
    expect(clients.promptClient.promptsByTopicIDsExport).to.not.have.been.called;
  });

  it('maps a gRPC error to an HTTP response', async () => {
    clients.promptClient.promptsByTopicIDsExport.rejects(
      new ConnectError('bad topic', Code.InvalidArgument),
    );

    const result = await handlePromptsByTopicIdsExport(sp(`topicIds=${TOPIC_A}`), clients);

    expect(result.status).to.equal(400);
    expect(result.body).to.include({ error: 'invalid_request', message: 'bad topic' });
  });

  it('rethrows an error that is not a gRPC error', async () => {
    clients.promptClient.promptsByTopicIDsExport.rejects(new Error('boom'));

    await expect(handlePromptsByTopicIdsExport(sp(`topicIds=${TOPIC_A}`), clients))
      .to.be.rejectedWith('boom');
  });
});
