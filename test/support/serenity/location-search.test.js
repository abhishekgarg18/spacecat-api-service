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
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import {
  clearLocationSearchCache,
  findExactLocation,
  LOCATION_CACHE_MAX_ENTRIES,
  LOCATION_CACHE_TTL_MS,
  searchLocations,
} from '../../../src/support/serenity/location-search.js';
import { SerenityTransportError } from '../../../src/support/serenity/serenity-transport-error.js';

use(chaiAsPromised);
use(sinonChai);

const IOWA = {
  id: 21145, name: 'Iowa, United States', type: 'State', country_code: 'us',
};

describe('location-search', () => {
  let sandbox;
  beforeEach(() => {
    sandbox = sinon.createSandbox();
    clearLocationSearchCache();
  });
  afterEach(() => {
    sandbox.restore();
    clearLocationSearchCache();
  });

  describe('searchLocations', () => {
    it('normalizes the items of a bare array and asks Semrush by text', async () => {
      const transport = { searchLocations: sandbox.stub().resolves([IOWA]) };
      const items = await searchLocations(transport, 'Iowa, United States');
      expect(items).to.deep.equal([{
        id: 21145, name: 'Iowa, United States', type: 'state', countryCode: 'US',
      }]);
      expect(transport.searchLocations).to.have.been.calledOnceWithExactly({ q: 'Iowa, United States' });
    });

    it('accepts wrapped bodies and drops items without a name', async () => {
      const bodies = [
        { items: [IOWA] }, { data: [IOWA] }, { locations: [IOWA] },
      ];
      for (const [i, body] of bodies.entries()) {
        const transport = { searchLocations: sandbox.stub().resolves(body) };
        // eslint-disable-next-line no-await-in-loop
        expect(await searchLocations(transport, `q${i}`)).to.have.length(1);
      }
      const odd = {
        searchLocations: sandbox.stub().resolves([
          null, 'x', { name: '  ' }, {
            id: 'x', name: '50309, Iowa, United States', countryCode: 'us',
          }, { name: 'Bavaria, Germany' },
        ]),
      };
      expect(await searchLocations(odd, 'odd')).to.deep.equal([
        {
          id: null, name: '50309, Iowa, United States', type: null, countryCode: 'US',
        },
        {
          id: null, name: 'Bavaria, Germany', type: null, countryCode: null,
        },
      ]);
      const empty = { searchLocations: sandbox.stub().resolves([]) };
      expect(await searchLocations(empty, 'nowhere')).to.deep.equal([]);
    });

    it('rejects an unrecognized body as an upstream error and does not cache it', async () => {
      for (const body of [null, 'text', { other: [] }]) {
        const transport = { searchLocations: sandbox.stub().resolves(body) };
        // eslint-disable-next-line no-await-in-loop
        await expect(searchLocations(transport, 'Iowa')).to.be.rejectedWith(SerenityTransportError)
          .and.eventually.have.property('status', 502);
      }
      const transport = { searchLocations: sandbox.stub().resolves([IOWA]) };
      expect(await searchLocations(transport, 'Iowa')).to.have.length(1);
    });

    it('trims the text and shares one in-flight call for the same text', async () => {
      let release;
      const transport = {
        searchLocations: sandbox.stub().returns(new Promise((resolve) => { release = resolve; })),
      };
      const first = searchLocations(transport, ' Iowa, United States ');
      const second = searchLocations(transport, 'Iowa, United States');
      release([IOWA]);
      expect(await first).to.deep.equal(await second);
      expect(transport.searchLocations).to.have.been.calledOnceWithExactly({ q: 'Iowa, United States' });
    });

    it('never lets one caller decide another casing: the cache key keeps the case', async () => {
      const transport = { searchLocations: sandbox.stub().resolves([IOWA]) };
      await searchLocations(transport, 'Iowa, United States');
      await searchLocations(transport, 'IOWA, UNITED STATES');
      expect(transport.searchLocations.args.map(([query]) => query.q))
        .to.deep.equal(['Iowa, United States', 'IOWA, UNITED STATES']);
    });

    it('a caller that waited on a failed shared call asks again with its own transport', async () => {
      let fail;
      const first = {
        searchLocations: sandbox.stub().returns(new Promise((resolve, reject) => {
          fail = reject;
        })),
      };
      const second = { searchLocations: sandbox.stub().resolves([IOWA]) };
      const firstCall = searchLocations(first, 'Iowa');
      const secondCall = searchLocations(second, 'Iowa');
      fail(new SerenityTransportError(403, 'forbidden for the first caller'));
      await expect(firstCall).to.be.rejectedWith(SerenityTransportError);
      expect(await secondCall).to.have.length(1);
      expect(second.searchLocations).to.have.been.calledOnce;
    });

    it('waiters on a shared call that failed for a reason other than 401 or 403 never ask again', async () => {
      let fail;
      const first = {
        searchLocations: sandbox.stub().returns(new Promise((resolve, reject) => {
          fail = reject;
        })),
      };
      const second = { searchLocations: sandbox.stub().resolves([IOWA]) };
      const third = { searchLocations: sandbox.stub().resolves([IOWA]) };
      const calls = [first, second, third].map((t) => searchLocations(t, 'Iowa'));
      fail(new SerenityTransportError(503, 'down'));
      const results = await Promise.allSettled(calls);
      expect(results.map((r) => [r.status, r.reason?.status])).to.deep.equal([
        ['rejected', 503], ['rejected', 503], ['rejected', 503],
      ]);
      expect(second.searchLocations).not.to.have.been.called;
      expect(third.searchLocations).not.to.have.been.called;
    });

    it('serves the same text from the cache for one hour, then asks again', async () => {
      let now = 1000;
      const transport = { searchLocations: sandbox.stub().resolves([IOWA]) };
      await searchLocations(transport, 'Iowa', { now: () => now });
      now += LOCATION_CACHE_TTL_MS - 1;
      await searchLocations(transport, 'Iowa', { now: () => now });
      expect(transport.searchLocations).to.have.been.calledOnce;
      now += 1;
      await searchLocations(transport, 'Iowa', { now: () => now });
      expect(transport.searchLocations).to.have.been.calledTwice;
    });

    it('does not cache a failure', async () => {
      const transport = { searchLocations: sandbox.stub() };
      transport.searchLocations.onFirstCall().rejects(new SerenityTransportError(503, 'down'));
      transport.searchLocations.onSecondCall().resolves([IOWA]);
      await expect(searchLocations(transport, 'Iowa')).to.be.rejectedWith(SerenityTransportError);
      expect(await searchLocations(transport, 'Iowa')).to.have.length(1);
    });

    it('evicts the oldest entry when the cache is full', async () => {
      const transport = { searchLocations: sandbox.stub().resolves([]) };
      for (let i = 0; i < LOCATION_CACHE_MAX_ENTRIES + 1; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await searchLocations(transport, `q${i}`);
      }
      await searchLocations(transport, `q${LOCATION_CACHE_MAX_ENTRIES}`);
      expect(transport.searchLocations).to.have.callCount(LOCATION_CACHE_MAX_ENTRIES + 1);
      await searchLocations(transport, 'q0');
      expect(transport.searchLocations).to.have.callCount(LOCATION_CACHE_MAX_ENTRIES + 2);
    });
  });

  describe('findExactLocation', () => {
    const items = [
      {
        id: 1, name: 'Georgia', type: 'country', countryCode: 'GE',
      },
      {
        id: 21148, name: 'Georgia', type: 'state', countryCode: 'US',
      },
      {
        id: 3, name: 'Georgia Avenue', type: 'neighborhood', countryCode: 'US',
      },
    ];

    it('prefers the exact name in the project country over one without a country', () => {
      const listed = [{
        id: 9, name: 'Georgia', type: 'region', countryCode: null,
      }, ...items];
      expect(findExactLocation(listed, ' georgia ', 'US').id).to.equal(21148);
    });

    it('never matches an item in another country', () => {
      expect(findExactLocation(items, 'Georgia', 'FR')).to.equal(null);
      expect(findExactLocation(items, 'Georgia, United States', 'US')).to.equal(null);
    });

    it('accepts an item without a country, and any country when the project has none', () => {
      const noCountry = [{
        id: 9, name: 'Georgia', type: 'state', countryCode: null,
      }];
      expect(findExactLocation(noCountry, 'Georgia', 'US').id).to.equal(9);
      expect(findExactLocation(items, 'Georgia', null).id).to.equal(1);
    });
  });
});
