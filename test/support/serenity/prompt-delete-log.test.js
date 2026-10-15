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
import { PROMPT_TEXT_MAX_LENGTH } from '../../../src/support/prompt-removal-feedback.js';
import { logPromptDeleteEvent } from '../../../src/support/serenity/prompt-delete-log.js';
import { parseAuditLine } from './handlers/audit-log-test-utils.js';

describe('prompt deletion log text', () => {
  let sandbox;
  let log;
  let event;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    log = { info: sandbox.stub(), error: sandbox.stub() };
    event = {
      organizationId: 'org-1',
      brandId: 'brand-1',
      semrushWorkspaceId: 'workspace-1',
      semrushPromptId: 'prompt-1',
      geoTargetId: 2840,
      languageCode: 'en',
      callerId: 'caller-1',
      outcome: 'deleted',
    };
  });

  afterEach(() => sandbox.restore());

  it('caps redacted text while preserving error metadata and request provenance', () => {
    const secret = 'synthetic-token-for-redaction';
    const prefix = `Compare boots using Bearer ${secret} `;
    logPromptDeleteEvent(log, {
      ...event,
      outcome: 'error',
      status: 503,
      message: 'upstream unavailable',
      promptText: `${prefix}${'x'.repeat(PROMPT_TEXT_MAX_LENGTH)}`,
    });

    const [line] = log.error.firstCall.args;
    const payload = parseAuditLine(line);
    expect(line).not.to.include(secret);
    expect(payload).to.include({
      status: 503,
      message: 'upstream unavailable',
      outcome: 'error',
      promptTextSource: 'request',
      promptTextTruncated: true,
    });
    expect(payload.promptText).to.have.lengthOf(PROMPT_TEXT_MAX_LENGTH);
    expect(payload.promptText).to.include('[[REDACTED:bearer_token]]');
    expect(Object.keys(payload).at(-1)).to.equal('promptText');
  });

  it('redacts a credential crossing the cap before truncating', () => {
    const prefix = 'x'.repeat(PROMPT_TEXT_MAX_LENGTH - 10);
    logPromptDeleteEvent(log, {
      ...event,
      promptText: `${prefix} Bearer synthetic-token-for-redaction`,
    });

    const payload = parseAuditLine(log.info.firstCall.args[0]);
    expect(payload.promptText).to.equal(
      `${prefix} [[REDACTED:bearer_token]]`.slice(0, PROMPT_TEXT_MAX_LENGTH),
    );
    expect(payload.promptTextTruncated).to.equal(true);
  });

  it('does not mark text at the cap as truncated', () => {
    logPromptDeleteEvent(log, { ...event, promptText: 'x'.repeat(PROMPT_TEXT_MAX_LENGTH) });

    const payload = parseAuditLine(log.info.firstCall.args[0]);
    expect(payload.promptText).to.have.lengthOf(PROMPT_TEXT_MAX_LENGTH);
    expect(payload.promptTextSource).to.equal('request');
    expect(payload).not.to.have.property('promptTextTruncated');
  });

  ['   ', '', 42, null, {}].forEach((promptText) => {
    it(`omits text metadata for invalid text ${JSON.stringify(promptText)}`, () => {
      logPromptDeleteEvent(log, { ...event, promptText });

      const payload = parseAuditLine(log.info.firstCall.args[0]);
      expect(payload).not.to.have.property('promptText');
      expect(payload).not.to.have.property('promptTextSource');
      expect(payload).not.to.have.property('promptTextTruncated');
    });
  });

  it('redacts credentials while retaining readable prompt text in a single JSON log line', () => {
    const promptText = 'Compare boots\nusing Bearer synthetic-token-for-redaction';
    logPromptDeleteEvent(log, { ...event, promptText });

    expect(log.info).to.have.been.calledOnce;
    const [line] = log.info.firstCall.args;
    expect(line).not.to.include('\n');
    expect(line).not.to.include('synthetic-token-for-redaction');
    expect(parseAuditLine(line).promptText)
      .to.equal('Compare boots\nusing [[REDACTED:bearer_token]]');
  });

  it('redacts prompt text on error outcomes too', () => {
    logPromptDeleteEvent(log, {
      ...event,
      outcome: 'error',
      status: 503,
      promptText: 'Compare boots using Bearer synthetic-token-for-redaction',
    });

    expect(log.error).to.have.been.calledOnce;
    expect(parseAuditLine(log.error.firstCall.args[0])).to.include({
      outcome: 'error',
      status: 503,
      promptText: 'Compare boots using [[REDACTED:bearer_token]]',
    });
  });

  it('omits prompt text when it was not supplied', () => {
    logPromptDeleteEvent(log, event);

    expect(parseAuditLine(log.info.firstCall.args[0])).not.to.have.property('promptText');
  });
});
