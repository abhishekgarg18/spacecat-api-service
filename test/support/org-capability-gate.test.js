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

import { requireOrgCapability } from '../../src/support/org-capability-gate.js';
import { StateLayerUnavailableError } from '../../src/support/state-layer-unavailable-error.js';

use(chaiAsPromised);
use(sinonChai);

describe('requireOrgCapability (LLMO-8808)', () => {
  let sandbox;
  let log;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    log = { info: sandbox.stub(), error: sandbox.stub() };
  });

  afterEach(() => {
    sandbox.restore();
  });

  const call = (hasOrgCapability, overrides = {}) => requireOrgCapability({
    context: {},
    accessControlUtil: { hasOrgCapability },
    organization: null,
    capability: 'llmo/can_configure',
    route: 'PATCH /x',
    legacy: 'member',
    log,
    ...overrides,
  });

  it('propagates an unexpected helper failure instead of answering 403 or 503', async () => {
    const boom = new Error('wiring fault');
    await expect(call(sandbox.stub().rejects(boom))).to.be.rejectedWith(boom);
    expect(log.error).to.not.have.been.called;
    expect(log.info).to.not.have.been.called;
  });

  it('answers 503 and logs only the upstream error code, never its message', async () => {
    const cause = Object.assign(new Error('relation "secret_detail" does not exist'), { code: '42P01' });
    const response = await call(
      sandbox.stub().rejects(new StateLayerUnavailableError('state layer query failed', { cause })),
      { capability: ['llmo/can_configure', 'aso/can_configure'], organizationId: 'org-1' },
    );
    expect(response.status).to.equal(503);
    expect(log.error).to.have.been.calledOnceWith(
      '[acl] State layer unavailable for PATCH /x - requested=llmo/can_configure or aso/can_configure organizationId=org-1 requestId=unknown: state layer query failed code=42P01',
    );
  });

  it('omits the code when the upstream error has none', async () => {
    const response = await call(sandbox.stub().rejects(new StateLayerUnavailableError('state layer unavailable')));
    expect(response.status).to.equal(503);
    expect(log.error.firstCall.args[0]).to.match(/: state layer unavailable$/);
  });

  it('logs unknown ids when neither an organization nor an override is given', async () => {
    const response = await call(sandbox.stub().resolves({
      allowed: false, reason: 'missing-capability', capability: 'llmo/can_configure',
    }));
    expect(response.status).to.equal(403);
    expect(log.info).to.have.been.calledOnceWith(
      '[acl] Denied PATCH /x - reason=missing-capability capability=llmo/can_configure organizationId=unknown requestId=unknown',
    );
  });

  it('names the brand in the deny and 503 logs of a brand-scoped write', async () => {
    const brandUuid = 'b8877000-0000-4000-8000-000000000001';
    await call(sandbox.stub().resolves({
      allowed: false, reason: 'missing-capability', capability: 'llmo/can_configure',
    }), { brandUuid, organizationId: 'org-1' });
    await call(
      sandbox.stub().rejects(new StateLayerUnavailableError('state layer unavailable')),
      { brandUuid, organizationId: 'org-1' },
    );

    expect(log.info.firstCall.args[0]).to.include(`organizationId=org-1 brandId=${brandUuid} requestId=`);
    expect(log.error.firstCall.args[0]).to.include(`organizationId=org-1 brandId=${brandUuid} requestId=`);
  });
});
