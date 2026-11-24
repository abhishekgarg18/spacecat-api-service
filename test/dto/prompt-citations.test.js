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
import { PromptCitationsDto } from '../../src/dto/prompt-citations.js';
import { ElementsTransportError } from '../../src/support/elements/errors.js';

['owned-citations', 'third-party-citations']
  .forEach((citationType) => describe(`PromptCitationsDto (${citationType})`, () => {
    let row;
    let params;
    const toJSON = (raw, query) => PromptCitationsDto.toJSON(raw, query, citationType);

    beforeEach(() => {
      params = { promptText: 'What is Frosted Mini-Wheats known for?' };
      row = {
        category: null,
        domain: 'example.com',
        stability: 'New',
        times_cited: 1,
        url: 'https://example.com/source',
      };
    });

    it('returns only the public citation fields without mutating or deduplicating rows', () => {
      const raw = { blocks: { data: [{ ...row, workspace_id: 'private' }, row] } };
      const result = toJSON(raw, params);
      expect(result).to.deep.equal({ prompt: params.promptText, [citationType]: [row, row] });
      expect(result[citationType][0]).not.to.equal(raw.blocks.data[0]);
      expect(raw.blocks.data[0]).to.have.property('workspace_id', 'private');
    });

    it('preserves category labels, upstream stability labels and zero counts', () => {
      row = {
        ...row, category: 'Food', stability: 'Increasing', times_cited: 0,
      };
      expect(toJSON({ blocks: { data: [row] } }, params))
        .to.deep.equal({ prompt: params.promptText, [citationType]: [row] });
    });

    it('returns an empty list only for a valid empty upstream array', () => {
      expect(toJSON({ blocks: { data: [] } }, params))
        .to.deep.equal({ prompt: params.promptText, [citationType]: [] });
    });

    it('omits prompt when no prompt filter was selected', () => {
      expect(toJSON({ blocks: { data: [row] } }, { topic: 'Furniture' }))
        .to.deep.equal({ topic: 'Furniture', [citationType]: [row] });
    });

    it('echoes the exact topic alongside the selected prompt, including empty results', () => {
      const topic = '  Black Friday and Holiday Furniture Deals  ';
      for (const data of [[row], []]) {
        expect(toJSON({ blocks: { data } }, { ...params, topic }))
          .to.deep.equal({ prompt: params.promptText, topic, [citationType]: data });
      }
    });

    it('omits both filter fields when neither was selected', () => {
      expect(toJSON({ blocks: { data: [row] } }, {}))
        .to.deep.equal({ [citationType]: [row] });
    });

    [null, {}, { blocks: {} }, { blocks: { data: {} } }].forEach((raw) => {
      it(`rejects a malformed envelope ${JSON.stringify(raw)}`, () => {
        expect(() => toJSON(raw, params))
          .to.throw(ElementsTransportError).with.property('status', 502);
      });
    });

    ['', '   ', null, undefined].forEach((missingDomain) => {
      it(`derives lowercased domain from url when upstream domain is ${JSON.stringify(missingDomain)}`, () => {
        const result = toJSON({
          blocks: { data: [{ ...row, domain: missingDomain, url: 'https://WWW.Example.COM/path' }] },
        }, params);
        expect(result[citationType]).to.deep.equal([
          { ...row, domain: 'example.com', url: 'https://WWW.Example.COM/path' },
        ]);
      });
    });

    [
      { category: undefined },
      { category: {} },
      { domain: 12 },
      { domain: '', url: 'invalid-url' },
      { stability: null },
      { stability: ' ' },
      { times_cited: '1' },
      { times_cited: -1 },
      { times_cited: 1.5 },
      { times_cited: Number.NaN },
      { times_cited: Number.MAX_SAFE_INTEGER + 1 },
      { url: 'invalid-url' },
      { url: undefined },
    ].forEach((invalid) => {
      it(`rejects malformed fields ${JSON.stringify(invalid)} without exposing row data`, () => {
        const raw = { blocks: { data: [row, { ...row, ...invalid }] } };
        expect(() => toJSON(raw, params))
          .to.throw(ElementsTransportError).with.property('status', 502);
        try {
          toJSON(raw, params);
        } catch (error) {
          expect(error.message).not.to.include(row.url);
          expect(error.message).not.to.include(params.promptText);
        }
      });
    });

    it('rejects null upstream rows', () => {
      expect(() => toJSON({ blocks: { data: [null] } }, params))
        .to.throw(ElementsTransportError);
    });
  }));
