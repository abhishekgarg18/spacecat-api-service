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

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

const read = (path) => readFileSync(new URL(path, import.meta.url));
const bytes = read('../fixtures/feature-flag-service/time/v1/cases.json');
const fixture = JSON.parse(bytes);
const schemasBytes = read('../../docs/feature-flag-service/contracts/v1/schemas.json');
const rpcBytes = read('../../docs/feature-flag-service/contracts/v1/rpc.json');
const schemas = JSON.parse(schemasBytes);
const rpc = JSON.parse(rpcBytes);
const hash = (value) => createHash('sha256').update(value).digest('hex');

describe('LLMO-10007 role-specific Time envelopes (not deployed evaluator proof)', () => {
  let ajv;
  before(() => {
    ajv = new Ajv2020({
      allErrors: true,
      strict: true,
      strictTypes: false,
      strictRequired: false,
      coerceTypes: false,
      strictNumbers: true,
    });
    addFormats(ajv);
    ajv.addSchema(schemas);
    ajv.addSchema(rpc);
  });

  it('pins the additive authority and unchanged schema inputs', () => {
    assert.equal(hash(bytes), 'c71551ed03535edfb64f5ded8a3d868d1390ed328d5196173721bada2f145a03');
    assert.equal(fixture.authority.path, 'test/fixtures/feature-flag-service/time/v1/cases.json');
    assert.equal(hash(schemasBytes), fixture.schemasSha256);
    assert.equal(hash(rpcBytes), fixture.rpcSha256);
    assert.equal(new Set(fixture.cases.map(({ id }) => id)).size, fixture.cases.length);
  });

  fixture.cases.forEach((item) => {
    it(`validates complete result and management requests: ${item.id}`, () => {
      const before = JSON.stringify(item);
      const result = ajv.getSchema(`${schemas.$id}#/$defs/EvaluateResponse`);
      assert.equal(result(item.response), item.expected.publishedSchema);
      for (const [family, request] of Object.entries(item.requests)) {
        const validate = ajv.getSchema(`${rpc.$id}#/$defs/rpc_fflags_list_${family}Request`);
        assert.equal(validate(request), item.expected.publishedSchema);
      }
      if (item.native) {
        assert.equal(ajv.getSchema(`${schemas.$id}#/$defs/Slot`)(item.native.slot), true);
        assert.equal(
          item.native.slot.changedAt,
          item.response.results[fixture.flagName].governingChangedAt,
        );
      }
      if (item.expected.producedProfile) {
        assert.equal(item.expected.javascript, true);
        assert.equal(item.expected.python, true);
      }
      assert.equal(JSON.stringify(item), before);
    });
  });

  it('rejects broken envelopes rather than validating only the timestamp', () => {
    const validate = ajv.getSchema(`${schemas.$id}#/$defs/EvaluateResponse`);
    const response = structuredClone(fixture.cases[0].response);
    delete response.results[fixture.flagName].governingChangedAt;
    assert.equal(validate(response), false);
    assert.equal(validate({}), false);
    for (const family of ['definitions', 'history']) {
      const request = structuredClone(fixture.cases[0].requests[family]);
      delete request.p_request.page;
      assert.equal(ajv.getSchema(`${rpc.$id}#/$defs/rpc_fflags_list_${family}Request`)(request), false);
    }
  });
});
