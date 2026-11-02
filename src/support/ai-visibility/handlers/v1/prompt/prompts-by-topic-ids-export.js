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

import { fromJson, toJson } from '@bufbuild/protobuf';
import {
  COUNTRY_ENUM,
  LLM_ENUM,
  ORDER_DIRECTION_ENUM,
} from '@quazar/ai-seo-ts/common/types_pb.js';
import {
  EXPORT_FILE_FORMAT_ENUM,
  ExportResponseSchema,
} from '@quazar/ai-seo-ts/v2/common/messages_pb.js';
import {
  PromptsByTopicIDsExportRequestSchema,
  PromptsByTopicIDsRequestSchema,
} from '@quazar/ai-seo-ts/v2/prompt/messages_pb.js';
import { PROMPTS_BY_TOPIC_IDS_REQUEST_ORDER_BY_ENUM } from '@quazar/ai-seo-ts/v2/prompt/enums_pb.js';
import {
  parseLimitOffset,
  engineToLlm,
  resolveCountry,
  resolveTopicIds,
  responseFromGrpcError,
  PROTO_FROM_JSON,
  PROTO_TO_JSON,
} from '../../../grpc-utils.js';

/**
 * CSV export of the prompts of one or more topics (Semrush
 * `PromptService.PromptsByTopicIDsExport`). Same request as
 * `/v1/prompt/prompts-by-topic-ids`; used by the Prompt Research "export selected
 * topics" action (LLMO-6110).
 *
 * Only the repeated `topicIds` param selects topics, matching the list route. Ids are
 * validated like the other topic-id routes: digits only, at most 50, at least one.
 */
export async function handlePromptsByTopicIdsExport(sp, clients) {
  const topicIdParams = new URLSearchParams(sp.getAll('topicIds').map((id) => ['topicIds', id]));
  const resolved = resolveTopicIds(topicIdParams);
  if (!resolved.ok) {
    return { status: resolved.status, body: resolved.body };
  }
  if (resolved.topicIds.length === 0) {
    return {
      status: 400,
      body: { error: 'invalid_request', message: 'topicIds is required' },
    };
  }

  const engine = engineToLlm(sp.get('engine')) || LLM_ENUM.ALL;
  const country = resolveCountry(sp) || COUNTRY_ENUM.US;
  const { limit, offset } = parseLimitOffset(sp);
  let request;
  try {
    const listRequest = fromJson(PromptsByTopicIDsRequestSchema, {
      country,
      llm: engine,
      topicIds: resolved.topicIds.map(String),
      order: {
        by: sp.get('sortBy')
          || PROMPTS_BY_TOPIC_IDS_REQUEST_ORDER_BY_ENUM.MENTIONED_BRANDS_COUNT,
        direction: sp.get('sortDirection') || ORDER_DIRECTION_ENUM.DESC,
      },
      range: { limit, offset },
    }, PROTO_FROM_JSON);
    request = fromJson(PromptsByTopicIDsExportRequestSchema, {
      request: listRequest,
      format: EXPORT_FILE_FORMAT_ENUM.CSV,
    }, PROTO_FROM_JSON);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid prompts by topic IDs export request';
    return { status: 400, body: { error: 'invalid_request', message } };
  }
  try {
    const response = await clients.promptClient.promptsByTopicIDsExport(request);
    return { status: 200, body: toJson(ExportResponseSchema, response, PROTO_TO_JSON) };
  } catch (error) {
    const mapped = responseFromGrpcError(error);
    if (mapped) {
      return mapped;
    }
    throw error;
  }
}
