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
import esmock from 'esmock';

describe('Mocking lifecycle example', () => {
  let createController;
  let sandbox;
  let readItemStub;
  let context;

  before(async () => {
    createController = (await esmock('../fixtures/mocking-example/controller.js', {
      '../fixtures/mocking-example/client.js': {
        // Resolve the current test's stub when called, not when the module loads.
        default: (...args) => readItemStub(...args),
      },
    })).default;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    readItemStub = sandbox.stub().resolves({ id: 'default-item' });
    context = { organizationId: 'default-org' };
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('uses this test\'s client behavior and factory context', async () => {
    readItemStub.resolves({ id: 'first-item' });
    context.organizationId = 'first-org';
    const controller = createController(context);

    const result = await controller.getItem('first-item');

    expect(result).to.deep.equal({ id: 'first-item', organizationId: 'first-org' });
    expect(readItemStub).to.have.been.calledOnceWithExactly('first-item');
  });

  // Keep this after the override case to exercise the hook's cross-test reset.
  // It passes alone too, but only the full file demonstrates reset after an override.
  it('starts with fresh behavior, call history, and context', async () => {
    expect(readItemStub).not.to.have.been.called;
    const controller = createController(context);

    const result = await controller.getItem('default-item');

    expect(result).to.deep.equal({ id: 'default-item', organizationId: 'default-org' });
    expect(readItemStub).to.have.been.calledOnceWithExactly('default-item');
  });

  it('propagates a client rejection through the controller', async () => {
    readItemStub.rejects(new Error('Client unavailable'));
    const controller = createController(context);

    await expect(controller.getItem('failed-item')).to.be.rejectedWith('Client unavailable');

    expect(readItemStub).to.have.been.calledOnceWithExactly('failed-item');
  });
});
