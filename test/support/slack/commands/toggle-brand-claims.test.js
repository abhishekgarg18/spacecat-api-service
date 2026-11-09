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
import nock from 'nock';
import BrandClaimsCommand from '../../../../src/support/slack/commands/toggle-brand-claims.js';
import { wrapSayForThread } from '../../../../src/utils/slack/base.js';
import {
  createSlackBrandTargetFixture, withValidBrandFilters, BRAND_A, ORG_ID, SITE_ID, OTHER_ID,
} from '../../../fixtures/slack-brand-target.js';

describe('BrandClaimsCommand: actual storage/client seam', () => {
  let sandbox;
  let fixture;
  let slack;
  let command;
  const messages = () => slack.say.args
    .map(([message]) => (typeof message === 'string' ? message : message.text)).join('\n');
  const execute = (verb = 'enable', target = BRAND_A) => command.execute(`${verb}-brand-claims ${target}`, slack);
  const noWrites = () => {
    expect(fixture.writes).to.have.length(0);
    sinon.assert.notCalled(fixture.configuration.save);
    sinon.assert.notCalled(fixture.configuration.enableHandlerForSite);
    sinon.assert.notCalled(fixture.configuration.disableHandlerForSite);
  };

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    fixture = createSlackBrandTargetFixture(sandbox);
    slack = { say: sandbox.stub().resolves(), user: 'U123' };
    command = BrandClaimsCommand(fixture.context);
  });

  afterEach(() => {
    nock.cleanAll();
    sandbox.restore();
  });

  it('registers both explicit verbs', withValidBrandFilters(() => fixture, () => {
    expect(command.phrases).to.deep.equal(['enable-brand-claims', 'disable-brand-claims']);
    expect(command.id).to.equal('brand-claims');
  }));

  it('locates a UUID through a non-deleted storage query before canonical admission', withValidBrandFilters(() => fixture, async () => {
    await execute();
    expect(Object.fromEntries(fixture.requests[0].query)).to.deep.equal({
      select: 'site_id', id: `eq.${BRAND_A}`, status: 'neq.deleted',
    });
    sinon.assert.calledWith(fixture.context.dataAccess.Site.findById, SITE_ID);
    expect(fixture.writes).to.have.length(1);
  }));

  it('never resolves the site from a deleted brand locator', withValidBrandFilters(() => fixture, async () => {
    fixture.rows[0].status = 'deleted';
    await execute();
    sinon.assert.notCalled(fixture.context.dataAccess.Site.findById);
    noWrites();
    expect(messages()).to.include('Active brand primary site not found');
    sinon.assert.called(fixture.context.log.info);
    sinon.assert.notCalled(fixture.context.log.error);
  }));

  ['enable', 'disable'].forEach((verb) => {
    [BRAND_A, 'https://example.com'].forEach((target) => {
      it(`${verb} preserves supported unique-primary behavior via ${target}`, withValidBrandFilters(() => fixture, async () => {
        await execute(verb, target);
        expect(fixture.rows[0].brand_claims_enabled).to.equal(verb === 'enable');
        expect(fixture.writes).to.have.length(1);
        const [{ query, body }] = fixture.writes;
        expect(Object.fromEntries(query)).to.include({
          id: `eq.${BRAND_A}`,
          organization_id: `eq.${ORG_ID}`,
          site_id: `eq.${SITE_ID}`,
          status: 'eq.active',
        });
        expect(body.updated_by).to.equal('slack:U123');
        sinon.assert.calledOnce(fixture.configuration.save);
        expect(messages()).to.include('legacy site-wide').and.include('not completed execution');
      }));
    });

    [false, true].forEach((reverse) => {
      it(`${verb} rejects shared A before writes, sibling order reversed=${reverse}`, withValidBrandFilters(() => fixture, async () => {
        fixture.addSibling();
        if (reverse) {
          fixture.rows.reverse();
        }
        const before = structuredClone(fixture.rows);
        await execute(verb);
        await execute(verb);
        noWrites();
        expect(fixture.rows).to.deep.equal(before);
        expect(messages()).to.include('Shared or linked brand execution is unavailable');
        expect(messages()).not.to.include(':white_check_mark:');
      }));
    });
  });

  ['pending', 'inactive', 'deleted', null].forEach((status) => {
    it(`rejects ${status} UUID before flag mutation`, withValidBrandFilters(() => fixture, async () => {
      fixture.rows[0].status = status;
      await execute();
      noWrites();
      expect(messages()).to.include(status === 'deleted' || status === null
        ? 'Active brand primary site not found' : 'Active brand target not found');
    }));
  });

  it('requires UUID selection for an ambiguous URL, never picks alphabetical sibling', withValidBrandFilters(() => fixture, async () => {
    fixture.addSibling();
    await execute('disable', 'https://example.com');
    noWrites();
    expect(messages()).to.include('explicit brand ID is required');
  }));

  it('rejects cross-org identity even when its locator names the requested site', withValidBrandFilters(() => fixture, async () => {
    fixture.rows[0].organization_id = OTHER_ID;
    await execute();
    noWrites();
    expect(messages()).to.include('Active brand target not found');
  }));

  it('rejects nonmember identity instead of mutating its returned site', withValidBrandFilters(() => fixture, async () => {
    fixture.rows[0].site_id = OTHER_ID;
    await execute();
    noWrites();
    expect(messages()).to.include('does not belong');
  }));

  ['not-a-uuid', '', `${BRAND_A} ignored`, 'aaaaaaaa-aaaa-4aaa-8aaa-invalid'].forEach((target) => {
    it(`rejects malformed/extra selector ${JSON.stringify(target)}`, withValidBrandFilters(() => fixture, async () => {
      await execute('disable', target);
      noWrites();
      expect(messages()).to.include(!target || target.includes(' ')
        ? 'Please provide a brand ID or site URL.'
        : `'${target}' is not a valid brand ID (UUID) or site URL.`);
      expect(messages()).to.include(command.usage());
      sinon.assert.notCalled(fixture.context.log.error);
    }));
  });

  it('rejects missing brand/site before mutation', withValidBrandFilters(() => fixture, async () => {
    fixture.rows.length = 0;
    await execute();
    noWrites();
    expect(messages()).to.include('primary site not found');
  }));

  [
    ['<!here>&<not-a-url|label>', '&lt;!here&gt;&amp;&lt;not-a-url|label&gt;'],
    ['<@U123>', '&lt;@U123&gt;'],
    ['&lt;not-a-url&gt;&amp;more', '&lt;not-a-url&gt;&amp;more'],
    ['&amp;lt;!here&amp;gt;', '&amp;lt;!here&amp;gt;'],
    ['*bad*_target_~name~', '*bad*_target_~name~'],
  ].forEach(([target, escaped]) => {
    it(`escapes invalid raw Slack target ${JSON.stringify(target)}`, withValidBrandFilters(() => fixture, async () => {
      await execute('disable', target);
      const text = `:warning: '${escaped}' is not a valid brand ID (UUID) or site URL.`;
      sinon.assert.calledTwice(slack.say);
      expect(slack.say.firstCall.args).to.deep.equal([{
        text,
        mrkdwn: false,
        parse: 'none',
        unfurl_links: false,
        unfurl_media: false,
      }]);
      expect(slack.say.lastCall.args).to.deep.equal([command.usage()]);
      noWrites();
    }));
  });

  it('rejects a missing primary site', withValidBrandFilters(() => fixture, async () => {
    fixture.context.dataAccess.Site.findById.resolves(null);
    await execute();
    noWrites();
  }));

  it('reports a URL that no longer resolves without writing', withValidBrandFilters(() => fixture, async () => {
    fixture.context.dataAccess.Site.findByBaseURL.resolves(null);
    await execute('disable', 'https://example.com');
    noWrites();
    expect(messages()).to.include('Site not found');
  }));

  it('preserves literal reply options through the real thread wrapper', withValidBrandFilters(() => fixture, async () => {
    const { say } = slack;
    slack.say = wrapSayForThread(say, 'thread');
    fixture.context.dataAccess.Site.findByBaseURL.resolves(null);
    await execute('disable', 'https://missing.example.com');
    sinon.assert.calledOnceWithExactly(say, {
      text: ':x: Site not found: https://missing.example.com',
      mrkdwn: false,
      parse: 'none',
      unfurl_links: false,
      unfurl_media: false,
      thread_ts: 'thread',
    });
    noWrites();
  }));

  [
    [
      '<https://missing.example.com/?a=1&b=2|label>',
      '&lt;https://missing.example.com/?a=1&amp;b=2|label&gt;',
    ],
    [
      'https://missing.example.com/?a=1&amp;b=2',
      'https://missing.example.com/?a=1&amp;b=2',
    ],
    [
      'https://missing.example.com/`name`/*bold*_italic_~strike~?a=1&b=2',
      'https://missing.example.com/`name`/*bold*_italic_~strike~?a=1&amp;b=2',
    ],
  ].forEach(([target, escaped]) => {
    it(`normalizes the missing-site echo ${JSON.stringify(target)} once`, withValidBrandFilters(() => fixture, async () => {
      fixture.context.dataAccess.Site.findByBaseURL.resolves(null);
      await execute('disable', target);
      sinon.assert.calledOnceWithExactly(slack.say, {
        text: `:x: Site not found: ${escaped}`,
        mrkdwn: false,
        parse: 'none',
        unfurl_links: false,
        unfurl_media: false,
      });
      noWrites();
    }));
  });

  it('does not mutate a target that becomes inactive before the conditional flag write', withValidBrandFilters(() => fixture, async () => {
    fixture.hooks.beforeWrite = () => {
      fixture.rows[0].status = 'inactive';
    };
    await execute('disable');
    expect(fixture.rows[0].brand_claims_enabled).to.equal(true);
    expect(fixture.writes).to.have.length(1);
    sinon.assert.notCalled(fixture.configuration.save);
    expect(messages()).to.include('no longer active').and.include('No flag or audit changes');
  }));

  it('rejects a pending sibling binding without touching the active brand', withValidBrandFilters(() => fixture, async () => {
    fixture.addSibling();
    fixture.rows[1].status = 'pending';
    await execute('disable');
    noWrites();
  }));

  it('reports missing storage explicitly', withValidBrandFilters(() => fixture, async () => {
    fixture.context.dataAccess.services.postgrestClient = null;
    await execute();
    noWrites();
    expect(messages()).to.include('storage is not available');
  }));

  it('reports lookup failure without writing or hiding retry advice', withValidBrandFilters(() => fixture, async () => {
    fixture.failRead('lookup unavailable');
    await execute();
    noWrites();
    expect(messages()).to.include('Retry the request');
    expect(messages()).not.to.include('lookup unavailable');
    sinon.assert.calledOnce(fixture.context.log.error);
    sinon.assert.notCalled(fixture.context.log.info);
  }));

  it('does not alter scheduling after a failed flag write', withValidBrandFilters(() => fixture, async () => {
    fixture.failWrite('flag unavailable');
    await execute();
    noWrites();
    expect(messages()).to.include('flag update was not confirmed')
      .and.include('site audit update was not attempted')
      .and.include('same brand UUID');
    expect(messages()).not.to.include('flag unavailable');
    sinon.assert.calledOnce(fixture.context.log.error);
    expect(messages()).not.to.include(':white_check_mark:');
  }));

  [false, true].forEach((configurationFails) => {
    it(`escapes stored brand markup when the audit update fails=${configurationFails}`, withValidBrandFilters(() => fixture, async () => {
      fixture.rows[0].name = '<!channel> & <https://example.net|label>';
      sandbox.stub(fixture.site, 'getBaseURL').returns('https://example.com/?a=1&b=2');
      if (configurationFails) {
        fixture.configuration.save.rejects(new Error('config unavailable'));
      }
      await execute('disable');
      expect(messages()).to.include(configurationFails ? 'was not confirmed' : ':white_check_mark:');
      expect(messages()).to.include('"&lt;!channel&gt; &amp; &lt;https://example.net|label&gt;"')
        .and.not.include('<!channel>').and.not.include('<https://example.net');
      if (!configurationFails) {
        expect(messages()).to.include('https://example.com/?a=1&amp;b=2');
      } else {
        expect(messages()).not.to.include('https://example.com/');
      }
      expect(fixture.rows[0].brand_claims_enabled).to.equal(false);
      expect(fixture.writes).to.have.length(1);
      sinon.assert.calledOnce(fixture.configuration.save);
    }));
  });

  it('reports the committed flag and unconfirmed configuration with safe recovery', withValidBrandFilters(() => fixture, async () => {
    fixture.configuration.save.rejects(new Error('config unavailable'));
    await execute('disable');
    expect(fixture.rows[0].brand_claims_enabled).to.equal(false);
    expect(fixture.writes).to.have.length(1);
    expect(messages()).to.include('brand flag was disabled')
      .and.include('not confirmed').and.include('same brand UUID')
      .and.include('Do not toggle the shared site manually');
    expect(messages()).not.to.include(':white_check_mark:');
    expect(messages()).not.to.include('config unavailable');
    sinon.assert.calledWith(fixture.context.log.error, sinon.match.string, sinon.match({ message: 'config unavailable' }));
  }));

  it('rechecks admission after the flag write before changing a now-shared gate', withValidBrandFilters(() => fixture, async () => {
    fixture.context.dataAccess.Configuration.findLatest.callsFake(() => {
      throw new Error('must not reach configuration');
    });
    fixture.hooks.afterWrite = () => fixture.addSibling();
    await execute('disable');
    expect(fixture.rows[0].brand_claims_enabled).to.equal(false);
    expect(fixture.rows[1].brand_claims_enabled).to.equal(true);
    sinon.assert.notCalled(fixture.context.dataAccess.Configuration.findLatest);
    expect(messages()).to.include('brand flag was disabled').and.include('not confirmed');
    expect(messages()).to.include('Shared or linked brand execution is unavailable');
    sinon.assert.notCalled(fixture.context.log.error);
  }));

  it('logs terminal target refusals as business outcomes, without permitting writes', withValidBrandFilters(() => fixture, async () => {
    fixture.addSibling();
    await execute();
    noWrites();
    sinon.assert.calledOnce(fixture.context.log.info);
    sinon.assert.notCalled(fixture.context.log.error);
    expect(messages()).to.include('Shared or linked brand execution is unavailable');
  }));

  it('keeps unexpected locator failures in logs rather than the generic Slack error helper', withValidBrandFilters(() => fixture, async () => {
    const error = new Error('private backend detail');
    fixture.context.dataAccess.Site.findById.rejects(error);
    await execute();
    noWrites();
    sinon.assert.calledWith(fixture.context.log.error, error);
    expect(messages()).to.include('check service logs').and.not.include(error.message);
  }));

  it('replays unique-primary changes using the same target and actor fallback', withValidBrandFilters(() => fixture, async () => {
    delete slack.user;
    await execute('disable', BRAND_A.toUpperCase());
    await execute('disable', BRAND_A);
    expect(fixture.writes).to.have.length(2);
    expect(fixture.rows[0]).to.include({ id: BRAND_A, brand_claims_enabled: false, updated_by: 'slack' });
  }));
});
