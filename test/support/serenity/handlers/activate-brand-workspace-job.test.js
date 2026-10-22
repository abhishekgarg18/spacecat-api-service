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

import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import {
  ACTIVATE_BRAND_WORKSPACE_JOB_TYPE,
  activateBrandWorkspaceJobHandler,
} from '../../../../src/support/serenity/handlers/activate-brand-workspace-job.js';

use(chaiAsPromised);
use(sinonChai);

describe('handlers/activate-brand-workspace-job.js', () => {
  let log;
  let brand;
  let context;

  const makeJob = (metadata) => ({ getMetadata: () => metadata });

  beforeEach(() => {
    log = { info: sinon.stub() };
    brand = {
      getStatus: sinon.stub().returns('active'),
      setStatus: sinon.stub(),
      save: sinon.stub(),
    };
    context = { log, dataAccess: { Brand: { findById: sinon.stub().resolves(brand) } } };
  });

  it('exposes the job type the runner dispatches on', () => {
    expect(ACTIVATE_BRAND_WORKSPACE_JOB_TYPE).to.equal('serenity-activate-brand-workspace');
  });

  it('reports 200 active with no markets when the brand is already active, and never writes', async () => {
    const result = await activateBrandWorkspaceJobHandler(context, makeJob({ brandId: 'b1', wasPending: true }));

    expect(result).to.deep.equal({ status: 200, body: { brandId: 'b1', status: 'active', markets: [] } });
    expect(context.dataAccess.Brand.findById).to.have.been.calledOnceWithExactly('b1');
    expect(brand.setStatus).to.not.have.been.called;
    expect(brand.save).to.not.have.been.called;
    expect(log.info).to.not.have.been.called;
  });

  it('reports 207 with the current status (never resurrecting it) when a concurrent deactivate moved the brand to pending', async () => {
    brand.getStatus.returns('pending');

    const result = await activateBrandWorkspaceJobHandler(context, makeJob({ brandId: 'b1', wasPending: true }));

    expect(result).to.deep.equal({ status: 207, body: { brandId: 'b1', status: 'pending', markets: [] } });
    expect(brand.setStatus).to.not.have.been.called;
    expect(brand.save).to.not.have.been.called;
    expect(log.info).to.have.been.calledWithMatch(/no longer active/, {
      brandId: 'b1', wasPending: true, currentStatus: 'pending',
    });
  });

  it('reports 207 deleted when the brand was hard-deleted before the chain ran', async () => {
    context.dataAccess.Brand.findById.resolves(null);

    const result = await activateBrandWorkspaceJobHandler(context, makeJob({ brandId: 'b1' }));

    expect(result).to.deep.equal({ status: 207, body: { brandId: 'b1', status: 'deleted', markets: [] } });
    expect(log.info).to.have.been.calledWithMatch(/no longer exists/, { brandId: 'b1', wasPending: false });
  });

  it('defaults wasPending to false and tolerates null metadata by looking up an undefined brand', async () => {
    context.dataAccess.Brand.findById.resolves(null);

    const result = await activateBrandWorkspaceJobHandler(context, makeJob(null));

    expect(context.dataAccess.Brand.findById).to.have.been.calledOnceWithExactly(undefined);
    expect(result.status).to.equal(207);
    expect(result.body.status).to.equal('deleted');
  });

  it('reports a brand without a status getter as 207 with an undefined status', async () => {
    context.dataAccess.Brand.findById.resolves({});

    const result = await activateBrandWorkspaceJobHandler(context, makeJob({ brandId: 'b1' }));

    expect(result).to.deep.equal({ status: 207, body: { brandId: 'b1', status: undefined, markets: [] } });
  });

  it('works without a logger on either non-active path', async () => {
    context.log = undefined;
    brand.getStatus.returns('ignored');
    expect((await activateBrandWorkspaceJobHandler(context, makeJob({ brandId: 'b1' }))).status).to.equal(207);

    context.dataAccess.Brand.findById.resolves(null);
    expect((await activateBrandWorkspaceJobHandler(context, makeJob({ brandId: 'b1' }))).status).to.equal(207);
  });

  it('propagates a lookup failure instead of swallowing it', async () => {
    context.dataAccess.Brand.findById.rejects(new Error('db down'));

    await expect(activateBrandWorkspaceJobHandler(context, makeJob({ brandId: 'b1' })))
      .to.be.rejectedWith('db down');
  });
});
