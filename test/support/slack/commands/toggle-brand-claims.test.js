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
  createSlackBrandTargetFixture, withValidBrandFilters, BRAND_A, BRAND_B, ORG_ID, SITE_ID, OTHER_ID,
} from '../../../fixtures/slack-brand-target.js';

describe('BrandClaimsCommand: actual storage/client seam', () => {
  let sandbox;
  let fixture;
  let slack;
  let command;
  const messages = () => slack.say.args
    .map(([message]) => (typeof message === 'string' ? message : message.text)).join('\n');
  const executeRaw = (verb, args) => command.execute(`${verb}-brand-claims ${args}`, slack);
  const execute = (verb = 'enable', site = SITE_ID, brand = BRAND_A) => executeRaw(verb, `${site} ${brand}`);
  const useTargets = (targets = []) => {
    Object.assign(fixture.configuration, {
      hasJobTargets: sandbox.stub().returns(true),
      getJobTargets: sandbox.stub().returns(targets),
      addJobTarget: sandbox.stub().returns(true),
      removeJobTarget: sandbox.stub().returns(true),
    });
  };
  const noWrites = () => {
    expect(fixture.writes).to.have.length(0);
    sinon.assert.notCalled(fixture.configuration.save);
    sinon.assert.notCalled(fixture.configuration.addJobTarget);
    sinon.assert.notCalled(fixture.configuration.removeJobTarget);
    sinon.assert.notCalled(fixture.configuration.enableHandlerForSite);
    sinon.assert.notCalled(fixture.configuration.disableHandlerForSite);
  };

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    fixture = createSlackBrandTargetFixture(sandbox);
    useTargets();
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

  it('looks up a site ID with Site.findById, not by URL', withValidBrandFilters(() => fixture, async () => {
    await execute('enable', SITE_ID.toUpperCase());
    sinon.assert.calledOnceWithExactly(fixture.context.dataAccess.Site.findById, SITE_ID);
    sinon.assert.notCalled(fixture.context.dataAccess.Site.findByBaseURL);
    expect(fixture.writes).to.have.length(1);
  }));

  it('looks up a site URL with Site.findByBaseURL', withValidBrandFilters(() => fixture, async () => {
    await execute('enable', '<https://example.com|example.com>');
    sinon.assert.calledOnceWithExactly(fixture.context.dataAccess.Site.findByBaseURL, 'https://example.com');
    sinon.assert.notCalled(fixture.context.dataAccess.Site.findById);
    expect(fixture.writes).to.have.length(1);
  }));

  ['enable', 'disable'].forEach((verb) => {
    [SITE_ID, 'https://example.com'].forEach((target) => {
      it(`${verb} sets the flag and the target via ${target}`, withValidBrandFilters(() => fixture, async () => {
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
        const jobMethod = verb === 'enable' ? 'addJobTarget' : 'removeJobTarget';
        sinon.assert.calledOnceWithExactly(fixture.configuration[jobMethod], 'brand-claims', { siteId: SITE_ID, brandId: BRAND_A });
        sinon.assert.calledOnce(fixture.configuration.save);
        expect(messages()).to.include(`:white_check_mark: Brand Claims ${verb}d for brand "Zulu"`);
      }));
    });
  });

  it('stops before any write when the job has no targets record', withValidBrandFilters(() => fixture, async () => {
    fixture.configuration.hasJobTargets.returns(false);
    await execute();
    noWrites();
    expect(messages()).to.include('no targets yet').and.include('targets cutover');
    sinon.assert.notCalled(fixture.context.log.error);
  }));

  ['pending', 'inactive', 'deleted', null].forEach((status) => {
    it(`rejects ${status} UUID before flag mutation`, withValidBrandFilters(() => fixture, async () => {
      fixture.rows[0].status = status;
      await execute();
      noWrites();
      expect(messages()).to.include('Active brand target not found');
    }));
  });

  it('rejects a brand that is not primary for the given site', withValidBrandFilters(() => fixture, async () => {
    fixture.addSibling();
    await execute('enable', SITE_ID, OTHER_ID);
    noWrites();
    expect(messages()).not.to.include(':white_check_mark:');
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

  ['', SITE_ID, BRAND_A, 'https://example.com', `${SITE_ID} ${BRAND_A} ignored`].forEach((args) => {
    it(`requires exactly a site and a brand, args=${JSON.stringify(args)}`, withValidBrandFilters(() => fixture, async () => {
      await executeRaw('disable', args);
      noWrites();
      expect(messages()).to.include('Please provide a site (ID or URL) and a brand ID.')
        .and.include(command.usage());
      sinon.assert.notCalled(fixture.context.dataAccess.Site.findById);
      sinon.assert.notCalled(fixture.context.log.error);
    }));
  });

  ['not-a-uuid', 'https://example.com', 'aaaaaaaa-aaaa-4aaa-8aaa-invalid', '<@U123>'].forEach((brand) => {
    it(`rejects an invalid brand ID ${JSON.stringify(brand)} before any lookup`, withValidBrandFilters(() => fixture, async () => {
      await execute('enable', SITE_ID, brand);
      noWrites();
      expect(slack.say.firstCall.args[0]).to.include({
        text: `:warning: '${brand.replace('<', '&lt;').replace('>', '&gt;')}' is not a valid brand ID (UUID).`,
        mrkdwn: false,
      });
      expect(slack.say.lastCall.args).to.deep.equal([command.usage()]);
      sinon.assert.notCalled(fixture.context.dataAccess.Site.findById);
      sinon.assert.notCalled(fixture.context.dataAccess.Site.findByBaseURL);
    }));
  });

  it('rejects missing brand/site before mutation', withValidBrandFilters(() => fixture, async () => {
    fixture.rows.length = 0;
    await execute();
    noWrites();
    expect(messages()).to.include('Active brand target not found');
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
      const text = `:warning: '${escaped}' is not a valid site ID (UUID) or site URL.`;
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

  it('rejects a missing site ID', withValidBrandFilters(() => fixture, async () => {
    fixture.context.dataAccess.Site.findById.resolves(null);
    await execute();
    noWrites();
    expect(messages()).to.include(`Site not found: ${SITE_ID}`);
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

  it('disable still removes the target when the brand becomes inactive before the flag write', withValidBrandFilters(() => fixture, async () => {
    fixture.hooks.beforeWrite = () => {
      fixture.rows[0].status = 'inactive';
    };
    await execute('disable');
    expect(fixture.rows[0].brand_claims_enabled).to.equal(true);
    sinon.assert.calledOnce(fixture.configuration.removeJobTarget);
    sinon.assert.calledOnce(fixture.configuration.save);
    expect(messages()).to.include(`The brand flag for ${BRAND_A} was not disabled`);
  }));

  it('changes only the requested brand when a pending sibling shares the site', withValidBrandFilters(() => fixture, async () => {
    fixture.addSibling();
    fixture.rows[1].status = 'pending';
    await execute('disable');
    expect(fixture.rows.map((row) => row.brand_claims_enabled)).to.deep.equal([false, true]);
    sinon.assert.calledOnce(fixture.configuration.save);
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

  it('does not add the target after a failed flag write on enable', withValidBrandFilters(() => fixture, async () => {
    fixture.failWrite('flag unavailable');
    await execute();
    noWrites();
    expect(messages()).to.include(`The brand flag for ${BRAND_A} was not enabled`);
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
      expect(messages()).not.to.include('<!channel>').and.not.include('<https://example.net');
      if (!configurationFails) {
        expect(messages()).to.include(':white_check_mark:')
          .and.include('"&lt;!channel&gt; &amp; &lt;https://example.net|label&gt;"')
          .and.include('https://example.com/?a=1&amp;b=2');
      } else {
        expect(messages()).to.include('target update failed').and.not.include('https://example.com/');
      }
      expect(fixture.rows[0].brand_claims_enabled).to.equal(false);
      expect(fixture.writes).to.have.length(1);
      sinon.assert.calledOnce(fixture.configuration.save);
    }));
  });

  it('reports a failed configuration save and asks for a retry', withValidBrandFilters(() => fixture, async () => {
    fixture.configuration.save.rejects(new Error('config unavailable'));
    await execute('disable');
    expect(fixture.rows[0].brand_claims_enabled).to.equal(false);
    expect(fixture.writes).to.have.length(1);
    expect(messages()).to.include('target update failed').and.include('Retry the same command');
    expect(messages()).not.to.include(':white_check_mark:');
    expect(messages()).not.to.include('config unavailable');
    sinon.assert.calledWith(fixture.context.log.error, sinon.match.string, sinon.match({ message: 'config unavailable' }));
  }));

  it('logs terminal target refusals as business outcomes, without permitting writes', withValidBrandFilters(() => fixture, async () => {
    fixture.rows[0].status = 'inactive';
    await execute();
    noWrites();
    sinon.assert.calledOnce(fixture.context.log.info);
    sinon.assert.notCalled(fixture.context.log.error);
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
    await execute('disable', SITE_ID, BRAND_A.toUpperCase());
    await execute('disable', SITE_ID, BRAND_A);
    expect(fixture.writes).to.have.length(2);
    expect(fixture.rows[0]).to.include({ id: BRAND_A, brand_claims_enabled: false, updated_by: 'slack' });
  }));

  describe('brand targets', () => {
    it('adds the brand target on enable', withValidBrandFilters(() => fixture, async () => {
      await execute('enable');
      sinon.assert.calledWith(fixture.configuration.addJobTarget, 'brand-claims', { siteId: SITE_ID, brandId: BRAND_A });
      sinon.assert.calledOnce(fixture.configuration.save);
      expect(messages()).to.include('Site audit gate: on');
    }));

    it('removes the brand target and disables the last site gate on disable', withValidBrandFilters(() => fixture, async () => {
      fixture.configuration.isHandlerEnabledForSite.returns(true);
      await execute('disable');
      sinon.assert.calledWith(fixture.configuration.removeJobTarget, 'brand-claims', { siteId: SITE_ID, brandId: BRAND_A });
      sinon.assert.calledWith(fixture.configuration.disableHandlerForSite, 'brand-claims', fixture.site);
      expect(messages()).to.include('Brand Claims disabled').and.include('Site audit gate: off');
    }));

    it('keeps the site gate on disable while another brand target uses the site', withValidBrandFilters(() => fixture, async () => {
      useTargets([{ siteId: SITE_ID, brandId: OTHER_ID }]);
      fixture.configuration.isHandlerEnabledForSite.returns(true);
      await execute('disable');
      sinon.assert.notCalled(fixture.configuration.disableHandlerForSite);
      expect(messages()).to.include('Site audit gate: on');
    }));

    it('does not save the configuration when the target and site gate already exist', withValidBrandFilters(() => fixture, async () => {
      fixture.configuration.addJobTarget.returns(false);
      fixture.configuration.isHandlerEnabledForSite.returns(true);
      await execute('enable');
      sinon.assert.notCalled(fixture.configuration.save);
      expect(messages()).to.include('Brand Claims enabled').and.include('Site audit gate: on');
    }));

    it('enables one brand of a shared site by URL and leaves the sibling alone', withValidBrandFilters(() => fixture, async () => {
      fixture.addSibling();
      fixture.rows.forEach((row) => {
        Object.assign(row, { brand_claims_enabled: false });
      });
      await execute('enable', 'https://example.com', BRAND_A);
      expect(fixture.rows.map((row) => row.brand_claims_enabled)).to.deep.equal([true, false]);
      sinon.assert.calledOnceWithExactly(fixture.configuration.addJobTarget, 'brand-claims', { siteId: SITE_ID, brandId: BRAND_A });
      sinon.assert.calledOnce(fixture.configuration.save);
      expect(messages()).to.include('Brand Claims enabled for brand "Zulu"');
    }));

    it('enables one brand of a shared site by site ID', withValidBrandFilters(() => fixture, async () => {
      fixture.addSibling();
      fixture.rows[1].brand_claims_enabled = false;
      await execute('enable', SITE_ID, BRAND_B);
      expect(fixture.rows[1].brand_claims_enabled).to.equal(true);
      sinon.assert.calledOnceWithExactly(fixture.configuration.addJobTarget, 'brand-claims', { siteId: SITE_ID, brandId: BRAND_B });
      expect(messages()).to.include('Brand Claims enabled for brand "Alpha"');
    }));

    it('disables one brand of a shared site and keeps the sibling enabled', withValidBrandFilters(() => fixture, async () => {
      useTargets([{ siteId: SITE_ID, brandId: BRAND_A }, { siteId: SITE_ID, brandId: BRAND_B }]);
      fixture.addSibling();
      fixture.configuration.isHandlerEnabledForSite.returns(true);
      await execute('disable', 'https://example.com', BRAND_B);
      expect(fixture.rows.map((row) => row.brand_claims_enabled)).to.deep.equal([true, false]);
      sinon.assert.calledOnceWithExactly(fixture.configuration.removeJobTarget, 'brand-claims', { siteId: SITE_ID, brandId: BRAND_B });
      sinon.assert.calledOnce(fixture.configuration.save);
      expect(messages()).to.include('Brand Claims disabled for brand "Alpha"');
    }));

    it('removes a stale target whose brand is no longer active', withValidBrandFilters(() => fixture, async () => {
      useTargets([{ siteId: SITE_ID, brandId: OTHER_ID }]);
      await execute('disable', SITE_ID, OTHER_ID);
      sinon.assert.calledOnceWithExactly(fixture.configuration.removeJobTarget, 'brand-claims', { siteId: SITE_ID, brandId: OTHER_ID });
      sinon.assert.calledOnce(fixture.configuration.save);
      expect(fixture.rows[0].brand_claims_enabled).to.equal(true);
      expect(messages()).to.include(`The brand flag for ${OTHER_ID} was not disabled`)
        .and.include(`Brand Claims disabled for brand ${OTHER_ID}`);
    }));

    it('removes a stale target even when the flag write is not confirmed', withValidBrandFilters(() => fixture, async () => {
      useTargets([{ siteId: SITE_ID, brandId: OTHER_ID }]);
      fixture.failWrite('flag unavailable');
      await execute('disable', SITE_ID, OTHER_ID);
      sinon.assert.calledOnceWithExactly(fixture.configuration.removeJobTarget, 'brand-claims', { siteId: SITE_ID, brandId: OTHER_ID });
      expect(messages()).to.include(`The brand flag for ${OTHER_ID} was not disabled`)
        .and.include(`Brand Claims disabled for brand ${OTHER_ID}`);
    }));

    it('refuses to enable an inactive brand even when it has a stale target', withValidBrandFilters(() => fixture, async () => {
      useTargets([{ siteId: SITE_ID, brandId: OTHER_ID }]);
      await execute('enable', SITE_ID, OTHER_ID);
      noWrites();
      sinon.assert.notCalled(fixture.configuration.addJobTarget);
    }));

    it('refuses to disable an inactive brand that has no target on the site', withValidBrandFilters(() => fixture, async () => {
      useTargets([{ siteId: OTHER_ID, brandId: OTHER_ID }]);
      await execute('disable', SITE_ID, OTHER_ID);
      noWrites();
      sinon.assert.notCalled(fixture.configuration.removeJobTarget);
    }));

    it('rejects a pending brand on enable', withValidBrandFilters(() => fixture, async () => {
      fixture.rows[0].status = 'pending';
      await execute('enable', 'https://example.com');
      noWrites();
      expect(messages()).to.include('Active brand target not found');
    }));

    it('reports brand list lookup failures as retryable', withValidBrandFilters(() => fixture, async () => {
      fixture.failRead('db down');
      await execute('enable', 'https://example.com');
      noWrites();
      expect(messages()).to.include('Brand target validation is unavailable').and.not.include('db down');
    }));

    it('skips scheduling when every flag write is refused on enable', withValidBrandFilters(() => fixture, async () => {
      fixture.hooks.beforeWrite = () => {
        fixture.rows[0].status = 'pending';
      };
      await execute('enable', 'https://example.com');
      sinon.assert.notCalled(fixture.configuration.addJobTarget);
      sinon.assert.notCalled(fixture.configuration.save);
      expect(messages()).to.include(`The brand flag for ${BRAND_A} was not enabled`);
    }));
  });
});
