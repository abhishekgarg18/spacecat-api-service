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
import { readFile } from 'node:fs/promises';
import { describe, it } from 'mocha';
import Ajv2020 from 'ajv/dist/2020.js';
import {
  discoverInventory, importReady, reviewedRecord, inspectTarget, recordDigest, safeFailure,
  MigrationError,
  validateLedger, validateProtectedRecord,
} from '../../../tools/feature-flag-migration/ledger.js';
import { id, reviewedLedger, protectedFixture } from '../../fixtures/feature-flag-migration/protected-store.js';

function approved() {
  const { index, record } = reviewedLedger();

  const entry = {
    recordId: record.recordId,
    artifactRef: { artifactId: id(80), contentDigest: 'd'.repeat(64), cipherDigest: 'e'.repeat(64) },
    recordDigest: recordDigest(record),
    review: 'approved',
    readiness: 'import_ready',
  };

  index.records.push(entry);

  return { index, record, entry };
}

describe('migration reviewed ledger', () => {
  it('accepts a bound reviewed record, not a mutable approval alone', () => {
    const { index, record, entry } = approved();

    assert.equal(importReady(index, entry, record), record);

    record.newContract.defaultValue = true;

    assert.throws(() => importReady(index, entry, record));
  });

  for (const [label, commit, valid] of [
    ['string', 'a'.repeat(40), true],
    ['single-element array', ['a'.repeat(40)], false],
    ['malformed string', 'g'.repeat(40), false],
  ]) {
    it(`review4: consumer commit ${label} matches schema and runtime readiness`, async () => {
      const { index, entry, record } = approved();
      record.consumers[0].commit = commit;
      entry.recordDigest = recordDigest(record);
      validateLedger(index);
      const schema = JSON.parse(await readFile(new URL('../../../tools/feature-flag-migration/schemas/protected-record.schema.json', import.meta.url), 'utf8'));
      const checkSchema = new Ajv2020().compile(schema);
      assert.equal(checkSchema(record), valid);
      const operations = [
        () => validateProtectedRecord(record),
        () => reviewedRecord(index, entry, record),
        () => importReady(index, entry, record),
      ];
      operations.forEach((operation) => {
        if (valid) {
          assert.equal(operation(), record);
        } else {
          assert.throws(operation, { code: 'INVALID_LEDGER' });
        }
      });
    });
  }

  for (const [label, mutate] of [
    ['incomplete source', (x) => {
      Object.assign(x.index.sources.stored, { status: 'blocked' });
    }],
    ['unresolved meaning', (x) => {
      Object.assign(x.record.review, { status: 'unresolved' });
    }],
    ['no disposition', (x) => {
      Object.assign(x.record, { disposition: null });
    }],
    ['no deployed evidence', (x) => {
      Object.assign(x.record.consumers[0], { deploymentRef: null });
    }],
    ['no new mapping', (x) => {
      Object.assign(x.record, { newContract: null });
    }],
    ['wrong environment', (x) => {
      Object.assign(x.record, { environment: 'other' });
    }],
  ]) {
    it(`blocks import: ${label}`, () => {
      const x = approved();

      mutate(x);

      x.entry.recordDigest = recordDigest(x.record);

      assert.throws(() => importReady(x.index, x.entry, x.record));
    });
  }

  for (const [type, value] of [['boolean', false], ['int', -3], ['uint', 0], ['double', 1.5], ['string', '😀\\u0000']]) {
    it(`preserves approved scalar ${type}`, () => {
      const x = approved();

      Object.assign(x.record.newContract, { type, defaultValue: value, disabledValue: value });

      assert.equal(validateProtectedRecord(x.record).newContract.defaultValue, value);
    });
  }

  for (const [label, bad] of [['null', null], ['object', {}], ['array', []],
    ['NaN', NaN], ['Infinity', Infinity], ['string_false', 'false']]) {
    it(`rejects invalid Boolean scalar ${label}`, () => {
      const x = approved();

      x.record.newContract.defaultValue = bad;

      assert.throws(() => validateProtectedRecord(x.record));
    });
  }

  it('requires all four union sources and rejects raw fields in the ordinary index', () => {
    const x = approved();

    x.index.organizationId = id(999);

    assert.throws(() => validateLedger(x.index));

    delete x.index.organizationId;

    delete x.index.sources.owner;

    assert.throws(() => validateLedger(x.index));
  });

  it('rejects duplicate records, NUL, unsafe integers and dot-only new names', () => {
    const x = approved();

    x.index.records.push(x.entry);

    assert.throws(() => validateLedger(x.index));

    x.record.newContract.fullName = '..';

    assert.throws(() => validateProtectedRecord(x.record));

    x.record.newContract.fullName = 'flag';

    x.record.newContract.type = 'string';

    x.record.newContract.disabledValue = '';

    x.record.newContract.defaultValue = 'ordinary';

    validateProtectedRecord(x.record);

    x.record.newContract.defaultValue = '\0';

    assert.throws(() => validateProtectedRecord(x.record));

    Object.assign(x.record.newContract, { type: 'int', defaultValue: 9007199254740992, disabledValue: 0 });

    assert.throws(() => validateProtectedRecord(x.record));
  });

  it('validates matching new schemas against actual runtime cases', async () => {
    const ajv = new Ajv2020();

    const x = approved();

    await Promise.all(([['ledger', x.index, validateLedger],
      ['protected-record', x.record, validateProtectedRecord]]).map(async ([name, value, validate]) => {
      const schema = JSON.parse(await readFile(new URL(`../../../tools/feature-flag-migration/schemas/${name}.schema.json`, import.meta.url), 'utf8'));

      const check = ajv.compile(schema);

      assert.equal(check(value), true);

      validate(value);

      const extra = { ...value, rawValue: 'SYNTHETIC_PRIVATE_SENTINEL' };

      assert.equal(check(extra), false);

      assert.throws(() => validate(extra));
    }));
  });

  it('unions deterministic distinct names while blocked access is never empty success', async () => {
    const packet = (names, status = 'complete') => ({
      names, status, evidenceRef: id(10), sourceIdentityRef: id(11),
    });

    const inputs = {
      stored: packet([{ product: 'LLMO', flagName: 'z_stored' }, { product: 'ASO', flagName: 'z_stored' }]),
      source: packet([{ product: 'LLMO', flagName: 'a_default' }, { product: 'ASO', flagName: 'a_default' }]),
      runtime: packet([{ product: 'ASO', flagName: 'z_stored' }]),
      owner: packet([], 'blocked'),
    };

    const pairs = (result) => result.names.map(({ product, flagName }) => [product, flagName]);

    const result = await discoverInventory({ environment: 'synthetic', inputs });

    assert.equal(result.status, 'incomplete');

    assert.deepEqual(pairs(result), [['ASO', 'a_default'], ['ASO', 'z_stored'],
      ['LLMO', 'a_default'], ['LLMO', 'z_stored']]);

    assert.deepEqual(result.names[1].sources.map((s) => s.kind), ['stored', 'runtime']);

    inputs.owner = packet([{ product: 'ASO', flagName: 'newly_found' }]);

    const rediscovery = await discoverInventory({ environment: 'synthetic', inputs });

    assert.equal(rediscovery.status, 'complete');

    assert.deepEqual(pairs(rediscovery), [['ASO', 'a_default'], ['ASO', 'newly_found'],
      ['ASO', 'z_stored'], ['LLMO', 'a_default'], ['LLMO', 'z_stored']]);
  });

  it('classifies exact source pairs without remapping; lookup errors stay unavailable', async () => {
    const row = [id(1), id(2), id(3)];

    await Promise.all((['current_pair', 'wrong_owner', 'nonexistent']).map(async (status) => {
      const got = await inspectTarget(row, async (pair) => {
        assert.equal(pair.organizationId, row[1]);

        assert.equal(pair.brandId, row[2]);

        return { status, evidenceRef: id(4) };
      });

      assert.equal(got.status, status);

      assert.equal(row[1], id(2));
    }));

    assert.equal((await inspectTarget(row, async () => {
      throw Error('SYNTHETIC_PRIVATE_SENTINEL');
    })).status, 'lookup_unavailable');

    assert.equal((await inspectTarget(row)).status, 'not_checked');
  });

  it('never formats raw upstream errors', () => {
    assert.deepEqual(safeFailure(Error('SYNTHETIC_PRIVATE_SENTINEL')), { stage: 'cli', code: 'FAILED' });

    const forged = new MigrationError('export', 'FAILED');

    forged.code = 'SYNTHETIC_PRIVATE_SENTINEL';

    assert.deepEqual(safeFailure(forged), { stage: 'cli', code: 'FAILED' });
  });

  it('matches each frozen string-field bound independently in Unicode code points', async () => {
    const frozen = JSON.parse(await readFile(new URL('../../../docs/feature-flag-service/contracts/v1/schemas.json', import.meta.url), 'utf8'));
    const schema = JSON.parse(await readFile(new URL('../../../tools/feature-flag-migration/schemas/protected-record.schema.json', import.meta.url), 'utf8'));
    const ajv = new Ajv2020();
    ajv.addSchema(frozen);
    const pinned = ajv.getSchema(`${frozen.$id}#/$defs/StringValue`);
    const candidateSchema = ajv.compile(schema);
    for (const field of ['defaultValue', 'disabledValue']) {
      for (const [value, valid] of [['a'.repeat(4096), true], ['a'.repeat(4097), false],
        ['😀'.repeat(4096), true], ['😀'.repeat(4097), false]]) {
        const { record } = approved();
        Object.assign(record.newContract, { type: 'string', defaultValue: '', disabledValue: '' });
        record.newContract[field] = value;
        assert.equal(pinned(value), valid);
        if (valid) {
          validateProtectedRecord(record);
        } else {
          assert.throws(() => validateProtectedRecord(record));
        }
        assert.equal(candidateSchema(record), valid, field);
      }
    }
  });
  it('review1: opens the index artifactRef and independently verifies its semantic record', async () => {
    const f = await protectedFixture();

    try {
      const { index, record } = reviewedLedger();

      const pending = await f.store.beginCreate();

      await pending.write(JSON.stringify({ schemaVersion: '1', record }, null, 2));

      const receipt = await pending.complete();

      const entry = {
        recordId: record.recordId,
        artifactRef: {
          artifactId: receipt.artifactId,
          contentDigest: receipt.contentDigest,
          cipherDigest: receipt.cipherDigest,
        },
        recordDigest: recordDigest(record),
        review: 'approved',
        readiness: 'import_ready',
      };

      index.records.push(entry);

      assert.notEqual(entry.artifactRef.contentDigest, entry.recordDigest);

      validateLedger(index);

      const schema = JSON.parse(await readFile(new URL('../../../tools/feature-flag-migration/schemas/ledger.schema.json', import.meta.url), 'utf8'));

      assert.equal(new Ajv2020().compile(schema)(index), true);

      const chunks = [];

      for await (const chunk of await f.store.openVerified(entry.artifactRef)) {
        chunks.push(chunk);
      }

      const decoded = JSON.parse(Buffer.concat(chunks).toString()).record;

      assert.equal(recordDigest(decoded), entry.recordDigest);

      assert.deepEqual(importReady(index, entry, decoded), record);
    } finally {
      await f.close();
    }
  });

  it('review1: matches environment bounds in code points for ASCII and supplementary text', async () => {
    const schema = JSON.parse(await readFile(new URL('../../../tools/feature-flag-migration/schemas/ledger.schema.json', import.meta.url), 'utf8'));

    const check = new Ajv2020().compile(schema);

    for (const [environment, valid] of [['a'.repeat(64), true], ['😀'.repeat(64), true],
      ['a'.repeat(65), false], ['😀'.repeat(65), false]]) {
      const { index } = reviewedLedger();

      index.environment = environment;

      assert.equal(check(index), valid);

      if (valid) {
        assert.equal(validateLedger(index), index);
      } else {
        assert.throws(() => validateLedger(index));
      }
    }
  });

  it('review1: isolates complete-source evidence and index approval in both validators', async () => {
    const schema = JSON.parse(await readFile(new URL('../../../tools/feature-flag-migration/schemas/ledger.schema.json', import.meta.url), 'utf8'));

    const check = new Ajv2020().compile(schema);

    for (const kind of ['stored', 'source', 'runtime', 'owner']) {
      const { index } = approved();

      index.sources[kind].evidenceRef = null;

      assert.equal(check(index), false);

      assert.throws(() => validateLedger(index), { code: 'INVALID_LEDGER' });

      index.sources[kind].status = 'partial';

      assert.equal(check(index), true);

      validateLedger(index);
    }

    const { index, entry, record } = approved();

    entry.review = 'unresolved';

    assert.equal(check(index), false);

    assert.throws(() => validateLedger(index), { code: 'INVALID_LEDGER' });

    entry.readiness = 'blocked';

    assert.equal(check(index), true);

    validateLedger(index);

    assert.throws(() => importReady(index, entry, record), { code: 'UNRESOLVED' });
  });

  it('review1: independently rejects each scalar field in schema and runtime', async () => {
    const schema = JSON.parse(await readFile(new URL('../../../tools/feature-flag-migration/schemas/protected-record.schema.json', import.meta.url), 'utf8'));

    const check = new Ajv2020().compile(schema);

    const types = [
      ['boolean', false, ['false', null, 0]],
      ['int', 0, [0.5, 9007199254740992, '0', null]],
      ['uint', 0, [-1, 0.5, 9007199254740992, null]],
      ['double', 0.5, ['0.5', false, null]],
      ['string', '', [false, null, '\0']],
    ];

    for (const [type, valid, invalid] of types) {
      for (const field of ['defaultValue', 'disabledValue']) {
        for (const bad of invalid) {
          const { record } = approved();

          Object.assign(record.newContract, { type, defaultValue: valid, disabledValue: valid });

          assert.equal(check(record), true);

          validateProtectedRecord(record);

          record.newContract[field] = bad;

          assert.equal(check(record), false, `${type}/${field}`);

          assert.throws(() => validateProtectedRecord(record), { code: 'INVALID_LEDGER' });
        }
      }
    }
  });
  it('review2: semantic digests ignore nested object-key insertion order, not array order', () => {
    const reverse = (value) => {
      if (Array.isArray(value)) {
        return value.map(reverse);
      }
      if (value !== null && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).reverse()
          .map(([key, item]) => [key, reverse(item)]));
      }
      return value;
    };
    const { record } = approved();
    const reordered = reverse(record);
    assert.deepEqual(reordered, record);
    assert.notDeepEqual(Object.keys(reordered), Object.keys(record));
    assert.equal(recordDigest(reordered), recordDigest(record));
    const literal = '{"a":false,"z":"😀"}';
    const expected = createHash('sha256').update(literal, 'utf8').digest('hex');
    assert.equal(recordDigest({ z: '😀', a: false }), expected);
  });

  for (const disposition of ['migrate', 'merge', 'retire', 'business_state']) {
    it(`review2: reviews ${disposition} and imports only migrate/merge`, () => {
      const { index, entry, record } = approved();
      record.disposition = disposition;
      if (disposition === 'retire' || disposition === 'business_state') {
        record.newContract = null;
        entry.readiness = 'blocked';
      }
      entry.recordDigest = recordDigest(record);
      validateLedger(index);
      validateProtectedRecord(record);
      assert.equal(reviewedRecord(index, entry, record), record);
      if (disposition === 'migrate' || disposition === 'merge') {
        assert.equal(importReady(index, entry, record), record);
      } else {
        assert.throws(() => importReady(index, entry, record), { code: 'UNRESOLVED' });
        entry.readiness = 'import_ready';
        assert.throws(() => importReady(index, entry, record), { code: 'UNRESOLVED' });
      }
    });
  }

  for (const disposition of ['retire', 'business_state']) {
    it(`review2: unused ${disposition} needs complete approved evidence, not an invented consumer`, () => {
      const { index, entry, record } = approved();
      record.source.flagName = 'synthetic_unused';
      record.disposition = disposition;
      record.newContract = null;
      record.consumers = [];
      entry.readiness = 'blocked';
      entry.recordDigest = recordDigest(record);
      validateLedger(index);
      validateProtectedRecord(record);
      assert.equal(reviewedRecord(index, entry, record), record);
      assert.throws(() => importReady(index, entry, record), { code: 'UNRESOLVED' });
      index.sources.runtime.status = 'not_checked';
      index.sources.runtime.evidenceRef = null;
      assert.throws(() => reviewedRecord(index, entry, record), { code: 'UNRESOLVED' });
      index.sources.runtime = { status: 'complete', evidenceRef: id(62) };
      entry.review = 'unresolved';
      record.review = { status: 'unresolved', reference: null };
      entry.recordDigest = recordDigest(record);
      validateLedger(index);
      validateProtectedRecord(record);
      assert.throws(() => reviewedRecord(index, entry, record), { code: 'UNRESOLVED' });
      assert.equal(record.consumers.length, 0);
    });
  }
});
