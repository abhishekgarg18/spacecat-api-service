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
import { isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import {
  deriveIdempotentBrandId,
  readIdempotencyKey,
} from '../../src/support/brand-idempotency.js';

describe('brand-idempotency', () => {
  const ORG_A = '9033554c-de8a-44ac-a356-09b51af8cc28';
  const ORG_B = '11111111-2222-4333-8444-555555555555';

  describe('deriveIdempotentBrandId', () => {
    it('is deterministic, and a valid v5-shaped UUID for any key', () => {
      ['k', 'ünï-cødé ✓', ' ', 'x'.repeat(256), '../../etc/passwd'].forEach((key) => {
        const id = deriveIdempotentBrandId(ORG_A, key);
        expect(id).to.equal(deriveIdempotentBrandId(ORG_A, key));
        expect(isValidUUID(id)).to.equal(true);
        expect(id[14]).to.equal('5');
        expect('89ab').to.include(id[19]);
      });
    });

    it('derives the same id for an upper- or mixed-case organization id', () => {
      expect(deriveIdempotentBrandId(ORG_A.toUpperCase(), 'one'))
        .to.equal(deriveIdempotentBrandId(ORG_A, 'one'));
    });

    it('differs per key and per organization, and never echoes the key', () => {
      expect(deriveIdempotentBrandId(ORG_A, 'one')).to.not.equal(deriveIdempotentBrandId(ORG_A, 'two'));
      expect(deriveIdempotentBrandId(ORG_A, 'one')).to.not.equal(deriveIdempotentBrandId(ORG_B, 'one'));
      const asUuid = 'a1111111-1111-4111-b111-111111111111';
      expect(deriveIdempotentBrandId(ORG_A, asUuid)).to.not.equal(asUuid);
    });
  });

  describe('readIdempotencyKey', () => {
    it('reads case-insensitively and trims', () => {
      expect(readIdempotencyKey({ pathInfo: { headers: { 'Idempotency-Key': ' abc ' } } })).to.equal('abc');
      expect(readIdempotencyKey({ pathInfo: { headers: { 'IDEMPOTENCY-KEY': 'abc' } } })).to.equal('abc');
    });

    it('returns null when absent, empty or whitespace-only', () => {
      expect(readIdempotencyKey({})).to.equal(null);
      expect(readIdempotencyKey({ pathInfo: { headers: { 'idempotency-key': '' } } })).to.equal(null);
      expect(readIdempotencyKey({ pathInfo: { headers: { 'idempotency-key': '  ' } } })).to.equal(null);
    });
  });
});
