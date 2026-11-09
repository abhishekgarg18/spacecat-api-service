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
import { readFileSync } from 'node:fs';
import { loadBundledSpec, operationsForTag } from './_lib/openapi-loader.js';

describe('Primary-site admission OpenAPI contract', () => {
  const operations = new Map(
    ['brands', 'serenity'].flatMap((tag) => operationsForTag(loadBundledSpec(), tag))
      .map(({ operationId, operation }) => [operationId, operation]),
  );

  it('documents typed fail-closed admission across every binding-sensitive route', () => {
    [
      'createBrandForOrgV2',
      'updateBrandForOrgV2',
      'activateBrandForOrg',
      'transitionBrandStatusForOrgV2',
      'activateSerenityBrand',
    ].forEach((id) => {
      const operation = operations.get(id);
      expect(operation, id).to.be.an('object');
      expect(operation.responses['409'].description, id).to.include('shared_sites_not_enabled');
      expect(operation.responses['409'].description, id).to.include('shared_site_not_eligible');
      expect(operation.responses['503'].description, id)
        .to.include('shared_site_qualification_unavailable')
        .and.to.include('shared_site_admission_unavailable')
        .and.to.include('retryable: true');
    });
  });

  it('retires unconditional occupied-target promises and documents post-vendor recovery', () => {
    const create = operations.get('createBrandForOrgV2');
    const update = operations.get('updateBrandForOrgV2');
    expect(create.description).to.include('LLMO/shared_primary_sites=true')
      .and.to.include('qualification').and.to.include('provisioningPending');
    expect(update.description).to.include('primarySiteUpdateIncomplete')
      .and.to.include('semrushSyncPending').and.to.include('recovery');
    [create, update].forEach((operation) => {
      expect(operation.responses['409'].description).not.to.include('siteUrlTaken');
      expect(operation.responses['409'].description).to.include('brand_stale_write');
    });
  });

  it('publishes structured admission retryability for both error families', () => {
    [
      ['updateBrandForOrgV2', 'code'],
      ['activateSerenityBrand', 'error'],
    ].forEach(([id, field]) => {
      const operation = operations.get(id);
      const { examples } = operation.responses['503'].content['application/json'];
      expect(examples, id).to.be.an('object');
      [
        ['missingAdmissionCapability', false],
        ['transientAdmissionUnavailable', true],
      ].forEach(([name, retryable]) => {
        const { value } = examples[name];
        expect(value).to.include({
          [field]: 'shared_site_admission_unavailable', retryable,
        });
        expect(value.message).to.be.a('string').and.not.to.equal('');
      });
    });
  });

  it('preserves activation partial-state responses separately from preflight unavailability', () => {
    const activation = operations.get('activateSerenityBrand');
    expect(activation.responses).to.include.all.keys('200', '207', '409', '502', '503');
    expect(activation.description).to.include('point-in-time')
      .and.to.include('provisioningPending').and.to.include('execution guards');
  });

  it('documents qualified first-workspace admission rather than the retired occupancy guard', () => {
    const guide = readFileSync(
      new URL('../../docs/llmo-brandalf-apis/brands-api.md', import.meta.url),
      'utf8',
    );
    const firstWorkspace = guide.split('An active anchored brand without a workspace')[1]
      ?.split('Flat re-saves')[0];
    expect(firstWorkspace).to.be.a('string')
      .and.to.include('transactional admission')
      .and.to.include('LLMO/shared_primary_sites=true')
      .and.to.include('qualification')
      .and.to.include('final write independently revalidates');
    expect(firstWorkspace).not.to.include('siteUrlTaken')
      .and.not.to.include('temporary guard');
  });
});
