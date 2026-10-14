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

import { readFileSync } from 'node:fs';
import { expect } from 'chai';
import yaml from 'js-yaml';
import {
  BRAND_SITE_AMBIGUOUS_CODE,
  BRAND_SITE_AMBIGUOUS_MESSAGE,
} from '../../src/support/brands-storage.js';

describe('Site-brand discovery OpenAPI contract', () => {
  it('keeps persisted ambiguity constants independent of the HTTP response builder', () => {
    const storage = readFileSync(new URL('../../src/support/brands-storage.js', import.meta.url), 'utf8');
    const builder = readFileSync(new URL('../../src/support/brand-site-ambiguity.js', import.meta.url), 'utf8');
    expect(storage).to.not.match(/from ['"](?:\.\/brand-site-ambiguity\.js|@adobe\/spacecat-shared-http-utils)['"]/);
    expect(builder).to.match(/from ['"]\.\/brands-storage\.js['"]/);
  });

  it('preserves Site PATCH conflicts alongside the closed discovery ambiguity contract', () => {
    const sites = yaml.load(readFileSync(new URL('../../docs/openapi/site-api.yaml', import.meta.url), 'utf8'));
    const brands = yaml.load(readFileSync(new URL('../../docs/openapi/brands-v2-api.yaml', import.meta.url), 'utf8'));
    const { patch } = sites.site;
    expect(patch.responses['409']).to.exist;
    const conflict = patch.responses['409'];
    ['shared_site_url_immutable', 'siteUrlTaken', 'quotaExceeded', BRAND_SITE_AMBIGUOUS_CODE]
      .forEach((code) => expect(conflict.description).to.include(code));
    expect(conflict.content['application/json'].schema.anyOf).to.deep.include(
      brands['v2-brand-for-org-site'].get.responses['409'].content['application/json'].schema,
    );
    expect(conflict.content['application/json'].schema.anyOf).to.deep.include({
      type: 'object',
      properties: {
        message: {
          type: 'string',
          example: 'Updating the URL of a shared primary site is not allowed',
        },
        code: { type: 'string', example: 'shared_site_url_immutable' },
      },
    });
    expect(patch.description).to.include('No site fields are updated');
  });

  it('documents privacy-safe singular usage telemetry without promising logging availability', () => {
    const api = yaml.load(readFileSync(new URL('../../docs/openapi/brands-v2-api.yaml', import.meta.url), 'utf8'));
    const { description } = api['v2-brand-for-org-site'].get;
    expect(description).to.include('attempts privacy-safe migration usage telemetry');
    expect(description).to.include('tokens, user identities and candidate brands');
    expect(description).to.include('does not change the identity response');
  });

  it('describes public discovery contracts without internal authorization mechanics', () => {
    const api = yaml.load(readFileSync(new URL('../../docs/openapi/brands-v2-api.yaml', import.meta.url), 'utf8'));
    ['v2-brand-for-org-site', 'v2-brands-for-org-site'].forEach((name) => {
      expect(api[name].get.description).to.not.match(/FACS|ReBAC|deferral|controller|brands\.site_id|brand_sites|brands_base_site_unique/);
      expect(api[name].get.description).to.not.match(/before merge|signoff|human.*approval/i);
      const failure = api[name].get.responses['500'];
      expect(failure.description).to.include('brand_discovery_group_limit_exceeded');
      expect(failure.description).to.include('Failed to resolve brand for site');
      expect(failure.content['application/json'].schema)
        .to.deep.equal({ $ref: './schemas.yaml#/V2BrandDiscoveryError' });
    });
  });

  it('allows future optional discovery error codes without closing the string schema', () => {
    const schemas = yaml.load(readFileSync(new URL('../../docs/openapi/schemas.yaml', import.meta.url), 'utf8'));
    const schema = schemas.V2BrandDiscoveryError;
    expect(schema.required).to.deep.equal(['message']);
    expect(schema.additionalProperties).to.equal(false);
    expect(schema.properties.code.type).to.equal('string');
    expect(schema.properties.code).to.not.have.property('enum');
    expect(schema.properties.code.description).to.include('brand_discovery_group_limit_exceeded');
    expect(schema.properties.code.example).to.equal('brand_discovery_group_limit_exceeded');
  });

  it('references a named ambiguity response without candidate metadata', () => {
    const api = yaml.load(readFileSync(new URL('../../docs/openapi/brands-v2-api.yaml', import.meta.url), 'utf8'));
    const schemas = yaml.load(readFileSync(new URL('../../docs/openapi/schemas.yaml', import.meta.url), 'utf8'));
    const response = api['v2-brand-for-org-site'].get.responses['409'];
    expect(response.content['application/json'].schema).to.deep.equal({
      $ref: './schemas.yaml#/V2BrandSiteAmbiguousError',
    });
    const schema = schemas.V2BrandSiteAmbiguousError;
    const message = BRAND_SITE_AMBIGUOUS_MESSAGE;
    expect(response.description).to.equal(message);
    expect(schema.description).to.include(message).and.include('no candidate metadata');
    expect(schema.type).to.equal('object');
    expect(schema.required).to.deep.equal(['message', 'code']);
    expect(schema.additionalProperties).to.equal(false);
    expect(Object.keys(schema.properties).sort()).to.deep.equal(['code', 'message']);
    expect(schema.properties.message.type).to.equal('string');
    expect(schema.properties.code.enum).to.deep.equal([BRAND_SITE_AMBIGUOUS_CODE]);
  });
});
