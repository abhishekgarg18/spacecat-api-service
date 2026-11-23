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

// @ts-check

import { ALLOWED_LOCATION_TYPES, findLocationById, isAllowedLocationType } from './location-search.js';
import { marketForGeoTargetId, resolveLocation } from './locations.js';
import { SerenityTransportError } from './serenity-transport-error.js';

/** @typedef {import('./rest-transport.js').SerenityTransport} SerenityTransport */

/**
 * A sub-national location for a new project (sub-national markets spec, section 7.3): Semrush
 * gets the exact search `name` as `location_name` (D7) and the country code.
 * @typedef {{
 *   geoTargetId: number, locationName: string, countryCode: string, type: string|null,
 * }} SubnationalLocation
 */

/**
 * @typedef {{ location: { kind: 'country', market: string } }
 *   | { location: { kind: 'subnational' } & SubnationalLocation }
 *   | { error: { status: 400, body: { error: string, message: string } } }} CreateLocationResult
 */

/**
 * Resolves the `geoTargetId` of a project create through the Semrush location search
 * (`?id=`, cached for one hour). A country (the existing `2000 + ISO numeric` lookup) resolves to
 * its ISO-2 market, so the create follows the `market` path unchanged. Any other location is
 * sub-national. An ID Semrush does not know, or a type outside the offered list (D1), is a 400.
 * A Semrush failure propagates, so nothing is created.
 *
 * Shared by every create path that accepts a geo target ID (the project create today, the
 * project-creation wizard later).
 * @param {SerenityTransport} transport - with the caller's token.
 * @param {number} geoTargetId - a positive integer.
 * @param {{allowedTypes?: readonly string[]|null, log?: any}} [options]
 * @returns {Promise<CreateLocationResult>}
 */
export async function resolveCreateLocation(
  transport,
  geoTargetId,
  { allowedTypes = ALLOWED_LOCATION_TYPES, log } = {},
) {
  const item = await findLocationById(transport, geoTargetId, { log });
  if (!item) {
    return {
      error: {
        status: 400,
        body: { error: 'unknownLocation', message: `Unknown location '${geoTargetId}'` },
      },
    };
  }
  if (!isAllowedLocationType(item.type, allowedTypes)) {
    return {
      error: {
        status: 400,
        body: {
          error: 'locationTypeNotAllowed',
          message: `Locations of type '${item.type}' are not offered`,
        },
      },
    };
  }
  const market = marketForGeoTargetId(geoTargetId);
  if (market && resolveLocation(market)) {
    return { location: { kind: 'country', market } };
  }
  if (item.countryCode === null) {
    throw new SerenityTransportError(
      502,
      `Semrush location search returned location ${geoTargetId} without a country`,
    );
  }
  return {
    location: {
      kind: 'subnational',
      geoTargetId,
      locationName: item.name,
      countryCode: item.countryCode,
      type: item.type,
    },
  };
}

/**
 * The default name of a sub-national project, without the brand prefix of a shared workspace
 * (D11): `<COUNTRY>-<first segment of the Semrush location name>-<language>`, for example
 * `US-Iowa-en`, `US-50309-en` or `DE-Bavaria-de`. Default names can repeat, for example for two
 * cities named Springfield; project names are never compared.
 * @param {{locationName: string, countryCode: string}} location
 * @param {string} languageCode - normalized.
 * @returns {string}
 */
export function subnationalProjectBaseName(location, languageCode) {
  const first = location.locationName.split(',')[0].trim();
  return `${location.countryCode}-${first || location.locationName.trim()}-${languageCode}`;
}
