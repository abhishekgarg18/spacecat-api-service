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
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { families, snapshotFlagSchema, text } from '../../../src/feature-flag-service/storage/contracts.js';

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const schemas = read('../../../docs/feature-flag-service/contracts/v1/schemas.json');
const rpc = read('../../../docs/feature-flag-service/contracts/v1/rpc.json');
const manifest = read('../../../docs/feature-flag-service/contracts/v1/rpc-families.json');
const { cases } = read('../../fixtures/feature-flag-service/v1/schema-cases.json');
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(schemas).addSchema(rpc);
describe('restricted RPC DTO parity with frozen v1', () => {
  it('covers exactly all 24 allowlisted function families', () => {
    expect(Object.values(families).map((f) => f.rpc).sort())
      .to.deep.equal(Object.keys(manifest.families).sort());
  });
  for (const [method, f] of Object.entries(families)) {
    for (const direction of ['request', 'response']) {
      const schemaName = `${f.rpc}${direction === 'request' ? 'Request' : 'Response'}`;
      const selected = cases.filter((v) => v.document === 'rpc' && v.schema === schemaName);
      it(`${method} ${direction} has real frozen coverage`, () => expect(selected).not.to.be.empty);
      for (const fixture of selected) {
        it(`${method}/${direction}: ${fixture.id}`, () => {
          const value = 'rawJson' in fixture ? JSON.parse(fixture.rawJson) : fixture.value;
          const validate = ajv.getSchema(`${rpc.$id}#/$defs/${schemaName}`);
          expect(validate(value), JSON.stringify(validate.errors)).to.equal(fixture.valid);
          expect(f[direction].safeParse(value).success).to.equal(fixture.valid);
        });
      }
      it(`${method}/${direction} rejects extra keys instead of stripping`, () => {
        const fixture = selected.find((v) => v.valid);
        expect(fixture).not.to.equal(undefined);
        const value = structuredClone(fixture.value);
        value.extra = true;
        expect(f[direction].safeParse(value).success).to.equal(false);
      });
    }
  }
  for (const fixture of cases.filter((v) => v.document === 'rpc' && v.schema === 'SnapshotFlag')) {
    it(`shared SnapshotFlag: ${fixture.id}`, () => {
      const value = 'rawJson' in fixture ? JSON.parse(fixture.rawJson) : fixture.value;
      expect(snapshotFlagSchema.safeParse(value).success).to.equal(fixture.valid);
    });
  }
  it('counts Unicode codepoints, rejects actual NUL only, and preserves input exactly', () => {
    expect(text(2).parse('😀é')).to.equal('😀é');
    expect(text(2).safeParse('😀éx').success).to.equal(false);
    expect(text(32).parse('\\u0000')).to.equal('\\u0000');
    expect(text(32).parse('\t\n\u0001')).to.equal('\t\n\u0001');
    for (const v of ['\0x', 'x\0x', 'x\0']) {
      expect(text(32).safeParse(v).success).to.equal(false);
    }
  });
  it('preserves the full pinned management cutoff domain, including fine fractions', () => {
    const { request } = families.listDefinitions;
    for (const notRequestedSince of ['0000-01-01t00:00:00z', '2026-01-01 01:00:00+01',
      '2016-12-31T23:59:60.5Z', '2026-01-01T00:00:00.123456789012345Z',
      '2026-01-01T00:00:00+23:59']) {
      const v = { p_request: { contractVersion: '1', page: {}, filters: { notRequestedSince } } };
      expect(ajv.getSchema(`${rpc.$id}#/$defs/rpc_fflags_list_definitionsRequest`)(v)).to.equal(true);
      expect(request.parse(v)).to.deep.equal(v);
    }
  });
});
