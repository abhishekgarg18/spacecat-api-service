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
import { isKnownInternalImsOrg } from '../../src/utils/ims.js';

describe('isKnownInternalImsOrg', () => {
  it('recognizes the existing internal and demo IMS orgs', () => {
    const internalImsOrgIds = [
      '908936ED5D35CC220A495CD4@AdobeOrg',
      '42A126776407096B0A495E50@AdobeOrg',
      '907136ED5D35CBF50A495CD4@AdobeOrg',
      '05791F3F677F1AE80A495CB0@AdobeOrg',
      '021654A663AF3D5A0A495FD4@AdobeOrg',
      '632645F86160D2940A495E6D@AdobeOrg',
      '812B47145DC5A2450A495C14@AdobeOrg',
      '3B962FB55F5F922E0A495C88@AdobeOrg',
      '38931D6666E3ECDA0A495E80@AdobeOrg',
      '7B4A0E7A5D6E2CA10A495EE1@AdobeOrg',
    ];

    internalImsOrgIds.forEach((imsOrgId) => {
      expect(isKnownInternalImsOrg(imsOrgId), imsOrgId).to.equal(true);
    });
  });

  it('does not classify an unlisted IMS org as known internal', () => {
    expect(isKnownInternalImsOrg('000000000000000000000000@AdobeOrg')).to.equal(false);
  });

  [
    ['Adobe Corp', '9E1005A551ED61CA0A490D45@AdobeOrg'],
    ['Adobe Tech Marketing', '7ABB3E6A5A7491460A495D61@AdobeOrg'],
  ].forEach(([name, imsOrgId]) => {
    it(`does not list ${name} for notification suppression`, () => {
      expect(isKnownInternalImsOrg(imsOrgId)).to.equal(false);
    });
  });

  [
    ['AEM Agentic Internal', '920B81666AA009DC0A495E1C@AdobeOrg'],
    ['AEM Trials Internal', '475E2C48636D18D80A495E04@AdobeOrg'],
    ['Commerce Internal PreProd v2', 'BB7E22B968FF91110A495F8C@AdobeOrg'],
    ['Adobe Production Test - Adobe Prod TAMs', 'EF691E8E6320DCB30A495CC0@AdobeOrg'],
    ['AEM EMEA Showcase', '1D6D216A680B59D70A495E79@AdobeOrg'],
    ['AEM JAPAC Showcase', 'AD64216A6810A3830A495C89@AdobeOrg'],
    ['Adobe Demo Hub', 'EE071D6965BBA62B0A495CAB@AdobeOrg'],
    ['Adobe Demo System', '8EBB33FE5E43BA110A495EF8@AdobeOrg'],
    ['Adobe Demo System Shared', '0E061E2D61F93F260A495FD6@AdobeOrg'],
    ['Adobe Commerce Optimizer Internal', '77C920686809469C0A495FE5@AdobeOrg'],
    ['Adobe Inc.', 'EE9332B3547CC74E0A4C98A1@AdobeOrg'],
    ['Adobe Showcase', '20BC21DB696622C60A495EE0@AdobeOrg'],
    ['Assets Essentials Beta 2', 'B38037C6616D082D0A495C36@AdobeOrg'],
    ['AEM XSC Showcase', '708E423B67F3C2050A495C27@AdobeOrg'],
    ['AEM Forms Internal01', '5A4521B65E37CAFC0A495FA6@AdobeOrg'],
    ['ScreensInternal', '86BD1D525E2224130A495CBB@AdobeOrg'],
  ].forEach(([name, imsOrgId]) => {
    it(`recognizes ${name} as known internal`, () => {
      expect(isKnownInternalImsOrg(imsOrgId)).to.equal(true);
    });
  });

  it('requires an exact IMS org ID rather than a name, UUID or partial match', () => {
    [
      'Assets Essentials Beta Org 1',
      '123e4567-e89b-42d3-a456-426614174000',
      '632645F86160D2940A495E6D',
      '632645F86160D2940A495E6D@AdobeOrg.extra',
      '632645f86160d2940a495e6d@adobeorg',
      ' 632645F86160D2940A495E6D@AdobeOrg ',
    ].forEach((value) => {
      expect(isKnownInternalImsOrg(value), value).to.equal(false);
    });
  });

  it('returns false for missing and non-string values without coercing them', () => {
    [undefined, null, '', 0, false, {}, [], ['632645F86160D2940A495E6D@AdobeOrg']]
      .forEach((value) => {
        expect(isKnownInternalImsOrg(value)).to.equal(false);
      });
  });
});
