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
import sinonChai from 'sinon-chai';
import sinon from 'sinon';
import esmock from 'esmock';

use(sinonChai);

describe('LinkBrand24ProjectCommand', () => {
  const BRAND_ID = 'a1b2c3d4-5678-90ab-cdef-1234567890ab';
  let context;
  let slackContext;
  let setStub;
  let LinkBrand24ProjectCommand;

  before(async () => {
    setStub = sinon.stub();
    LinkBrand24ProjectCommand = await esmock(
      '../../../../src/support/slack/commands/link-brand24-project.js',
      { '../../../../src/support/brands-storage.js': { setBrandBrand24ProjectId: setStub } },
    );
  });

  beforeEach(() => {
    setStub.reset();
    context = {
      dataAccess: { services: { postgrestClient: { from: sinon.stub() } } },
      log: { info: sinon.stub(), error: sinon.stub() },
    };
    slackContext = { say: sinon.spy(), user: 'U123' };
  });

  it('registers both keyword phrases', () => {
    const command = LinkBrand24ProjectCommand(context);
    expect(command.id).to.equal('link-brand24-project');
    expect(command.phrases).to.deep.equal(['link-brand24-project', 'unlink-brand24-project']);
  });

  it('links a brand to a Brand24 project', async () => {
    setStub.resolves({ id: BRAND_ID, name: 'Acme', brand24_project_id: '12345' });

    await LinkBrand24ProjectCommand(context)
      .execute(`link-brand24-project ${BRAND_ID} 12345`, slackContext);

    const args = setStub.firstCall.args[0];
    expect(args.brandId).to.equal(BRAND_ID);
    expect(args.brand24ProjectId).to.equal('12345');
    expect(args.updatedBy).to.equal('slack:U123');
    expect(slackContext.say.calledWithMatch(/linked to Brand24 project `12345`/)).to.be.true;
  });

  it('unlinks a brand and falls back to a generic actor without a user', async () => {
    setStub.resolves({ id: BRAND_ID, name: 'Acme', brand24_project_id: null });
    slackContext.user = undefined;

    await LinkBrand24ProjectCommand(context)
      .execute(`unlink-brand24-project ${BRAND_ID}`, slackContext);

    const args = setStub.firstCall.args[0];
    expect(args.brand24ProjectId).to.equal(null);
    expect(args.updatedBy).to.equal('slack');
    expect(slackContext.say.calledWithMatch(/unlinked from its Brand24 project/)).to.be.true;
  });

  it('rejects an invalid brand id', async () => {
    await LinkBrand24ProjectCommand(context)
      .execute('link-brand24-project nope 12345', slackContext);

    expect(setStub).to.not.have.been.called;
    expect(slackContext.say.calledWithMatch(/valid brand ID/)).to.be.true;
  });

  it('rejects a missing project id', async () => {
    const command = LinkBrand24ProjectCommand(context);
    await command.execute(`link-brand24-project ${BRAND_ID}`, slackContext);

    expect(setStub).to.not.have.been.called;
    expect(slackContext.say).to.have.been.calledOnceWithExactly(command.usage());
  });

  [
    { name: 'extra link tokens', message: `link-brand24-project ${BRAND_ID} 12 345` },
    { name: 'extra unlink tokens', message: `unlink-brand24-project ${BRAND_ID} 12345` },
    { name: 'missing link arguments', message: 'link-brand24-project' },
    { name: 'missing unlink arguments', message: 'unlink-brand24-project' },
  ].forEach(({ name, message }) => {
    it(`rejects ${name} with usage and no storage access`, async () => {
      const command = LinkBrand24ProjectCommand(context);
      await command.execute(message, slackContext);

      expect(setStub).to.not.have.been.called;
      expect(context.dataAccess.services.postgrestClient.from).to.not.have.been.called;
      expect(slackContext.say).to.have.been.calledOnceWithExactly(command.usage());
    });
  });

  it('accepts valid arguments separated by repeated whitespace', async () => {
    setStub.resolves({ id: BRAND_ID, name: 'Acme', brand24_project_id: '12345' });

    await LinkBrand24ProjectCommand(context)
      .execute(`  link-brand24-project   ${BRAND_ID}\t12345  `, slackContext);

    expect(setStub).to.have.been.calledOnce;
    expect(setStub.firstCall.args[0].brand24ProjectId).to.equal('12345');
    expect(slackContext.say.calledWithMatch(/linked to Brand24 project `12345`/)).to.be.true;
  });

  it('rejects a non-numeric project id', async () => {
    await LinkBrand24ProjectCommand(context)
      .execute(`link-brand24-project ${BRAND_ID} abc`, slackContext);

    expect(setStub).to.not.have.been.called;
    expect(slackContext.say.calledWithMatch(/numeric Brand24 project ID/)).to.be.true;
  });

  it('reports when brand storage is unavailable', async () => {
    context.dataAccess.services = {};

    await LinkBrand24ProjectCommand(context)
      .execute(`link-brand24-project ${BRAND_ID} 12345`, slackContext);

    expect(setStub).to.not.have.been.called;
    expect(slackContext.say.calledWithMatch(/Brand storage is not available/)).to.be.true;
  });

  it('reports when the brand is not found', async () => {
    setStub.resolves(null);

    await LinkBrand24ProjectCommand(context)
      .execute(`link-brand24-project ${BRAND_ID} 12345`, slackContext);

    expect(slackContext.say.calledWithMatch(/No brand found/)).to.be.true;
  });

  it('reports errors', async () => {
    setStub.rejects(new Error('boom'));

    await LinkBrand24ProjectCommand(context)
      .execute(`link-brand24-project ${BRAND_ID} 12345`, slackContext);

    expect(context.log.error).to.have.been.called;
    expect(slackContext.say.calledWithMatch(/boom/)).to.be.true;
  });
});
