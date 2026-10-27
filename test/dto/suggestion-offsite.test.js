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
import { SuggestionDto } from '../../src/dto/suggestion.js';

function fixture() {
  return {
    version: '2.0.0',
    id: 'recommendation-1',
    priority: 'medium',
    title: 'English recommendation',
    description: 'English description',
    rationale: 'English rationale',
    pipeline: { intents: [{ name: 'establish-visibility', family: 'Visibility' }] },
    bindings: { sources: [{ id: 'comments-source', url: 'https://youtube.com/watch?v=abc' }], topics: [] },
    impact: {
      signals: [{ signal: 'share_of_voice', direction: 'rise from zero' }],
      summary: 'English impact',
      i18n: { fr_fr: { summary: 'Impact traduit', signals: [{ signal: 'forged' }] } },
    },
    briefs: [{
      id: 'brief-1',
      title: 'English brief',
      description: 'English brief description',
      rationale: 'English brief rationale',
      owner: 'Content',
      priority: 'medium',
      spec: '# English brief\n\n## Angle\nEnglish full specification.\n',
      bindings: { sources: [{ id: 'comments-source' }], topics: [] },
      pipeline: { playbook: { name: 'produce-text', family: 'Production', artifact: 'Document' } },
      i18n: {
        fr_fr: {
          title: 'Brief traduit',
          description: 'Description traduite',
          rationale: 'Raison traduite',
          owner: 'Equipe contenu',
          spec: '# Brief traduit\n\n## Angle\nSpecification traduite.\n',
          id: 'forged-id',
          priority: 'high',
          pipeline: { playbook: { name: 'publish-now' } },
          bindings: { sources: [{ id: 'forged-source' }] },
        },
        ja_jp: { title: '\u30d6\u30ea\u30fc\u30d5', spec: '# \u30d6\u30ea\u30fc\u30d5\n\n\u8aac\u660e\n' },
      },
    }],
    i18n: {
      fr_fr: {
        title: 'Recommendation traduite',
        description: 'Description traduite',
        rationale: 'Raison traduite',
        version: '3.0.0',
        id: 'forged-parent',
        priority: 'high',
        briefs: [],
        impact: { summary: 'forged impact' },
        pipeline: { intents: [] },
      },
    },
  };
}

function entity(data) {
  return {
    getData: () => data,
    getId: () => 'recommendation-1',
    getOpportunityId: () => 'opportunity-1',
    getType: () => 'CONTENT_UPDATE',
    getRank: () => 0,
    getStatus: () => 'NEW',
    getKpiDeltas: () => undefined,
    getCreatedAt: () => '2026-10-26',
    getUpdatedAt: () => '2026-10-26',
    getUpdatedBy: () => 'system',
  };
}

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

describe('V2 offsite suggestion localization', () => {
  it('localizes each allowed node while protecting identity and derivation', () => {
    const original = fixture();
    const before = structuredClone(original);
    const result = SuggestionDto.toJSON(entity(freeze(original)), 'full', null, 'fr_fr');
    const { data } = result;
    expect(data.title).to.equal('Recommendation traduite');
    expect(data.description).to.equal('Description traduite');
    expect(data.rationale).to.equal('Raison traduite');
    expect(data.impact.summary).to.equal('Impact traduit');
    expect(data.briefs[0]).to.include({
      title: 'Brief traduit',
      description: 'Description traduite',
      rationale: 'Raison traduite',
      owner: 'Equipe contenu',
      id: 'brief-1',
      priority: 'medium',
    });
    expect(data.briefs[0].spec).to.equal(before.briefs[0].i18n.fr_fr.spec);
    expect(data.version).to.equal('2.0.0');
    expect(data.id).to.equal('recommendation-1');
    expect(data.priority).to.equal('medium');
    expect(result.rank).to.equal(0);
    expect(data.pipeline).to.deep.equal(before.pipeline);
    expect(data.bindings).to.deep.equal(before.bindings);
    expect(data.impact.signals).to.deep.equal(before.impact.signals);
    expect(data.briefs[0].pipeline).to.deep.equal(before.briefs[0].pipeline);
    expect(data.briefs[0].bindings).to.deep.equal(before.briefs[0].bindings);
    expect(original).to.deep.equal(before);
    expect(data).not.to.have.property('i18n');
    expect(data.impact).not.to.have.property('i18n');
    expect(data.briefs[0]).not.to.have.property('i18n');
  });

  [null, undefined].forEach((locale) => {
    it(`preserves nested translation maps without a locale (${locale}) without making the DTO canonical`, () => {
      const original = fixture();
      const before = structuredClone(original);
      const result = SuggestionDto.toJSON(entity(freeze(original)), 'full', null, locale).data;
      expect(result.title).to.equal(before.title);
      expect(result).not.to.have.property('i18n');
      expect(result.impact).to.deep.equal(before.impact);
      expect(result.briefs).to.deep.equal(before.briefs);
      expect(original).to.deep.equal(before);
    });
  });

  ['de_de'].forEach((locale) => {
    it(`keeps English and strips recognized locale maps for locale ${locale}`, () => {
      const original = fixture();
      const result = SuggestionDto.toJSON(entity(original), 'full', null, locale).data;
      expect(result.title).to.equal(original.title);
      expect(result.impact.summary).to.equal(original.impact.summary);
      expect(result.briefs[0].spec).to.equal(original.briefs[0].spec);
      expect(result.briefs[0].owner).to.equal('Content');
      expect(result).not.to.have.property('i18n');
      expect(result.impact).not.to.have.property('i18n');
      expect(result.briefs[0]).not.to.have.property('i18n');
      expect(original.briefs[0]).to.have.property('i18n');
    });
  });

  it('falls back per node and field without mixing spec chunks', () => {
    const original = fixture();
    delete original.briefs[0].i18n.fr_fr.spec;
    delete original.briefs[0].i18n.fr_fr.owner;
    const sibling = structuredClone(original.briefs[0]);
    sibling.id = 'brief-2';
    delete sibling.i18n;
    original.briefs.push(sibling);
    const result = SuggestionDto.toJSON(entity(original), 'full', null, 'fr_fr').data;
    expect(result.briefs[0].title).to.equal('Brief traduit');
    expect(result.briefs[0].spec).to.equal(original.briefs[0].spec);
    expect(result.briefs[0].owner).to.equal('Content');
    expect(result.briefs[1].title).to.equal('English brief');
    expect(result.briefs[1].spec).to.equal(original.briefs[1].spec);
  });

  it('uses Japanese brief translations independently of missing parent/impact translations', () => {
    const original = fixture();
    const result = SuggestionDto.toJSON(entity(original), 'full', null, 'ja_jp').data;
    expect(result.title).to.equal(original.title);
    expect(result.impact.summary).to.equal(original.impact.summary);
    expect(result.briefs[0].title).to.equal('\u30d6\u30ea\u30fc\u30d5');
    expect(result.briefs[0].spec).to.equal(original.briefs[0].i18n.ja_jp.spec);
    expect(result.briefs[0].description).to.equal(original.briefs[0].description);
  });

  [null, '', '   ', [], { forged: true }, 42].forEach((value) => {
    it(`ignores malformed v2 text translations ${JSON.stringify(value)}`, () => {
      const original = fixture();
      original.i18n.fr_fr.title = value;
      original.impact.i18n.fr_fr.summary = value;
      original.briefs[0].i18n.fr_fr.spec = value;
      const result = SuggestionDto.toJSON(entity(original), 'full', null, 'fr_fr').data;
      expect(result.title).to.equal(original.title);
      expect(result.impact.summary).to.equal(original.impact.summary);
      expect(result.briefs[0].spec).to.equal(original.briefs[0].spec);
    });
  });

  it('does not promote legacy-only fields into a v2 record', () => {
    const original = fixture();
    original.i18n.fr_fr.actionItems = ['Invented action'];
    const result = SuggestionDto.toJSON(entity(original), 'full', null, 'fr_fr').data;
    expect(result).not.to.have.property('actionItems');
  });

  ['1.0.0', '3.0.0', undefined].forEach((version) => {
    it(`does not interpret nested nodes for legacy or unknown version ${version}`, () => {
      const original = fixture();
      original.version = version;
      const result = SuggestionDto.toJSON(entity(original), 'full', null, 'fr_fr').data;
      expect(result.title).to.equal('Recommendation traduite');
      expect(result.impact).to.deep.equal(original.impact);
      expect(result.briefs).to.deep.equal(original.briefs);
    });
  });

  [undefined, null, 'invalid', [], [null, 'invalid', { title: 'English', i18n: null }]].forEach((briefs) => {
    it(`does not crash or reinterpret malformed historical brief nodes ${JSON.stringify(briefs)}`, () => {
      const original = fixture();
      original.briefs = briefs;
      original.impact = null;
      const result = SuggestionDto.toJSON(entity(original), 'full', null, 'fr_fr').data;
      expect(result.briefs).to.deep.equal(Array.isArray(briefs) && briefs.length > 0
        ? [null, 'invalid', { title: 'English' }] : briefs);
      expect(result.impact).to.equal(null);
    });
  });

  it('keeps lightweight views lightweight rather than adding a new shared projection', () => {
    const original = fixture();
    for (const view of ['minimal', 'summary']) {
      const result = SuggestionDto.toJSON(entity(original), view, null, 'fr_fr');
      expect(result).not.to.have.property('data');
    }
  });
});
