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

import {
  resolveCreateLocation,
  subnationalProjectBaseName,
} from '../../../src/support/serenity/create-location.js';
import { clearLocationSearchCache } from '../../../src/support/serenity/location-search.js';
import { SerenityTransportError } from '../../../src/support/serenity/serenity-transport-error.js';

use(chaiAsPromised);

/** A transport whose Semrush location search answers `?id=` with these items (live shape). */
const transportFor = (...locations) => ({
  searchLocations: sinon.stub().resolves({
    status: 'SUCCESS', action: 'get_locations', result: { locations },
  }),
});

const IOWA = {
  id: 21145, name: 'Iowa, United States', type: 'region', country_code: 'us',
};
const UNITED_STATES = {
  id: 2840, name: 'United States', type: 'country', country_code: 'us',
};

describe('create-location', () => {
  beforeEach(() => clearLocationSearchCache());
  afterEach(() => clearLocationSearchCache());

  describe('resolveCreateLocation', () => {
    it('resolves a country ID to its ISO-2 market, so the create follows the market path', async () => {
      expect(await resolveCreateLocation(transportFor(UNITED_STATES), 2840))
        .to.deep.equal({ location: { kind: 'country', market: 'US' } });
    });

    it('resolves a sub-national ID to its exact Semrush name and upper-case country', async () => {
      expect(await resolveCreateLocation(transportFor(IOWA, UNITED_STATES), 21145)).to.deep.equal({
        location: {
          kind: 'subnational',
          geoTargetId: 21145,
          locationName: 'Iowa, United States',
          countryCode: 'US',
          type: 'region',
        },
      });
    });

    it('answers 400 unknownLocation for an ID Semrush does not know', async () => {
      const transport = {
        searchLocations: sinon.stub().rejects(new SerenityTransportError(400, 'Bad Request')),
      };
      const result = await resolveCreateLocation(transport, 21999);
      expect(result).to.have.nested.property('error.status', 400);
      expect(result).to.have.nested.property('error.body.error', 'unknownLocation');
    });

    it('answers 400 locationTypeNotAllowed for a type outside the offered list (D1)', async () => {
      const result = await resolveCreateLocation(transportFor(IOWA), 21145, { allowedTypes: ['city'] });
      expect(result).to.have.nested.property('error.status', 400);
      expect(result).to.have.nested.property('error.body.error', 'locationTypeNotAllowed');
    });

    it('propagates a Semrush failure, and a sub-national answer without a country is a 502', async () => {
      const down = { searchLocations: sinon.stub().rejects(new SerenityTransportError(503, 'down')) };
      await expect(resolveCreateLocation(down, 21145)).to.be.rejectedWith(SerenityTransportError)
        .and.eventually.have.property('status', 503);
      const noCountry = transportFor({ id: 21145, name: 'Iowa, United States', type: 'region' });
      await expect(resolveCreateLocation(noCountry, 21145))
        .to.be.rejectedWith(SerenityTransportError, 'location 21145 without a country')
        .and.eventually.have.property('status', 502);
    });
  });

  describe('subnationalProjectBaseName (D11)', () => {
    it('uses the country, the first segment of the Semrush name and the language', () => {
      expect([
        { locationName: 'Iowa, United States', countryCode: 'US' },
        { locationName: '50309, Iowa, United States', countryCode: 'US' },
        { locationName: 'Bavaria, Germany', countryCode: 'DE' },
      ].map((location, i) => subnationalProjectBaseName(location, ['en', 'en', 'de'][i])))
        .to.deep.equal(['US-Iowa-en', 'US-50309-en', 'DE-Bavaria-de']);
    });

    it('keeps the whole name when its first segment is empty', () => {
      expect(subnationalProjectBaseName({ locationName: ' , Iowa', countryCode: 'US' }, 'en'))
        .to.equal('US-, Iowa-en');
    });
  });
});
