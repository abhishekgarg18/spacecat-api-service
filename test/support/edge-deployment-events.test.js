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
import {
  buildEdgeDeploymentEvents,
  normalizeEdgeDeploymentExample,
  resolveEdgeDeploymentTimestamp,
} from '../../src/support/edge-deployment-events.js';

const suggestion = ({
  id,
  opportunityId = 'opportunity-1',
  type = 'CONTENT_UPDATE',
  data = {},
}) => ({
  getId: () => id,
  getOpportunityId: () => opportunityId,
  getType: () => type,
  getData: () => data,
});

describe('Edge deployment events', () => {
  describe('resolveEdgeDeploymentTimestamp', () => {
    it('resolves millisecond timestamps and legacy tokowaka timestamps', () => {
      expect(resolveEdgeDeploymentTimestamp({ edgeDeployed: 1789740000000 }))
        .to.equal('2026-09-18T14:00:00.000Z');
      expect(resolveEdgeDeploymentTimestamp({ tokowakaDeployed: 1789740000000 }))
        .to.equal('2026-09-18T14:00:00.000Z');
    });

    it('prefers edgeDeployed and rejects malformed values', () => {
      expect(resolveEdgeDeploymentTimestamp({
        edgeDeployed: 1789740000000,
        tokowakaDeployed: 1789826400000,
      })).to.equal('2026-09-18T14:00:00.000Z');
      expect(resolveEdgeDeploymentTimestamp({ edgeDeployed: 'not-a-date' })).to.equal(null);
      expect(resolveEdgeDeploymentTimestamp({ edgeDeployed: null })).to.equal(null);
    });

    [
      ['numeric string', { edgeDeployed: '1789740000000' }, '2026-09-18T14:00:00.000Z'],
      ['ISO string', { edgeDeployed: '2026-09-18T14:00:00.000Z' }, '2026-09-18T14:00:00.000Z'],
      ['boolean true', { edgeDeployed: true }, null],
      ['false alongside a tokowaka timestamp', { edgeDeployed: false, tokowakaDeployed: 1789740000000 }, null],
      ['out-of-range number', { edgeDeployed: 1e20 }, null],
      ['non-finite number', { edgeDeployed: Number.POSITIVE_INFINITY }, null],
      ['no data', undefined, null],
    ].forEach(([label, data, expected]) => {
      it(`resolves ${label}`, () => {
        expect(resolveEdgeDeploymentTimestamp(data)).to.equal(expected);
      });
    });
  });

  describe('normalizeEdgeDeploymentExample', () => {
    it('normalizes FAQ evidence without returning the raw payload', () => {
      const result = normalizeEdgeDeploymentExample(suggestion({
        id: 'suggestion-1',
        data: {
          url: 'https://example.com/faq',
          item: {
            question: 'What is the return policy?',
            answer: 'Returns are accepted within 30 days.',
            sources: ['https://internal.example/source'],
          },
        },
      }), 'faq');

      expect(result).to.deep.equal({
        suggestionId: 'suggestion-1',
        url: 'https://example.com/faq',
        changeType: 'CONTENT_UPDATE',
        after: 'Returns are accepted within 30 days.',
        summary: 'What is the return policy?',
      });
      expect(result).to.not.have.property('sources');
    });

    it('bounds large before and after text', () => {
      const result = normalizeEdgeDeploymentExample(suggestion({
        id: 'suggestion-1',
        type: 'CODE_CHANGE',
        data: {
          url: 'https://example.com/page',
          contentBefore: 'a'.repeat(600),
          expectedContentAfter: 'b'.repeat(600),
        },
      }), 'generic-autofix-edge');

      expect(result.before).to.have.lengthOf(503);
      expect(result.after).to.have.lengthOf(503);
      expect(result.before).to.match(/\.\.\.$/);
      expect(result.after).to.match(/\.\.\.$/);
    });
  });

  describe('normalizeEdgeDeploymentExample evidence mapping', () => {
    [
      {
        type: 'prerender',
        data: { wordCountBefore: 10, wordCountAfter: 250 },
        expected: { summary: 'Prerendered content deployed to the edge', before: '10 words', after: '250 words' },
      },
      {
        type: 'prerender',
        data: { wordCountBefore: 'n/a' },
        expected: { summary: 'Prerendered content deployed to the edge' },
      },
      {
        type: 'readability',
        data: { displayText: 'Hard text', aiSuggestion: 'Easy text' },
        expected: { before: 'Hard text', after: 'Easy text' },
      },
      {
        type: 'summarization',
        data: { originalSummarizationText: 'Old', aiGeneratedSummarizationText: 'New' },
        expected: { before: 'Old', after: 'New' },
      },
      {
        type: 'toc',
        data: { explanation: 'Add a table of contents' },
        expected: { summary: 'Add a table of contents' },
      },
      {
        type: 'headings',
        data: { recommendedAction: 'Use one H1', explanation: 'ignored' },
        expected: { summary: 'Use one H1' },
      },
      {
        type: 'semantic-value-visibility',
        data: { contentBefore: '<p>a</p>', patchValue: '<p>b</p>', detectedText: 'hidden value' },
        expected: { before: '<p>a</p>', after: '<p>b</p>', summary: 'hidden value' },
      },
      {
        type: 'unknown-type',
        data: { textPreview: 'Before', patchValue: { html: '<b>x</b>' }, rationale: 42 },
        expected: { before: 'Before', after: '{"html":"<b>x</b>"}', summary: '42' },
      },
      {
        type: 'unknown-type',
        data: { contentBefore: '   ', expectedContentAfter: false },
        expected: { after: 'false' },
      },
    ].forEach(({ type, data, expected }, index) => {
      it(`maps ${type} evidence (case ${index + 1})`, () => {
        const result = normalizeEdgeDeploymentExample(
          suggestion({ id: `s-${index}`, data: { url: ' https://example.com/p ', ...data } }),
          type,
        );
        expect(result).to.deep.equal({
          suggestionId: `s-${index}`,
          url: 'https://example.com/p',
          changeType: 'CONTENT_UPDATE',
          ...expected,
        });
      });
    });

    it('falls back to pageUrl and omits a missing URL', () => {
      expect(normalizeEdgeDeploymentExample(
        suggestion({ id: 's1', data: { pageUrl: 'https://example.com/page' } }),
        'faq',
      ).url).to.equal('https://example.com/page');
      expect(normalizeEdgeDeploymentExample(suggestion({ id: 's2', data: null }), 'faq'))
        .to.deep.equal({ suggestionId: 's2', url: undefined, changeType: 'CONTENT_UPDATE' });
    });

    it('drops values that cannot be serialized', () => {
      const circular = {};
      circular.self = circular;
      expect(normalizeEdgeDeploymentExample(
        suggestion({ id: 's1', data: { url: 'https://example.com/a', contentBefore: circular } }),
        'generic-autofix-edge',
      )).to.not.have.property('before');
    });
  });

  describe('deployed content fields', () => {
    const deployedEvidence = (opportunityType, data) => {
      const [event] = buildEdgeDeploymentEvents(
        [suggestion({
          id: 's1',
          data: { url: 'https://example.com/p', edgeDeployed: 1789740000000, ...data },
        })],
        new Map([['opportunity-1', { title: 'T', type: opportunityType }]]),
      );
      return {
        after: event.examples[0].after,
        intendedValue: event.changeDetails.target.changes[0].intendedValue,
      };
    };

    [
      {
        label: 'readability with only transformRules.value',
        type: 'readability',
        data: { transformRules: { op: 'replace', selector: 'p', value: 'Deployed text' } },
        expected: 'Deployed text',
      },
      {
        label: 'readability where legacy aliases disagree with transformRules.value',
        type: 'readability',
        data: {
          transformRules: { op: 'replace', selector: 'p', value: 'Deployed text' },
          improvedText: 'Earlier proposal',
          aiSuggestion: 'Original AI suggestion',
        },
        expected: 'Deployed text',
      },
      {
        label: 'semantic-value-visibility with only semanticHtml',
        type: 'semantic-value-visibility',
        data: { semanticHtml: '<section><p>Deployed</p></section>' },
        expected: '<section><p>Deployed</p></section>',
      },
      {
        label: 'semantic-value-visibility where preview fields disagree with semanticHtml',
        type: 'semantic-value-visibility',
        data: {
          semanticHtml: '<section><p>Deployed</p></section>',
          expectedContentAfter: '<img /><blockquote>Preview</blockquote>',
          patchValue: 'Deployed; plain text',
        },
        expected: '<section><p>Deployed</p></section>',
      },
    ].forEach(({
      label, type, data, expected,
    }) => {
      it(`reports the deployed value for ${label}`, () => {
        expect(deployedEvidence(type, data)).to.deep.equal({
          after: expected,
          intendedValue: expected,
        });
      });
    });

    it('bounds long deployed semanticHtml', () => {
      const { after, intendedValue } = deployedEvidence('semantic-value-visibility', {
        semanticHtml: 'x'.repeat(600),
      });
      expect(after).to.have.lengthOf(503).and.match(/\.\.\.$/);
      expect(intendedValue).to.equal(after);
    });
  });

  describe('buildEdgeDeploymentEvents', () => {
    it('groups a deployment batch and returns three deterministic URL examples', () => {
      const deployedAt = 1789740000000;
      const suggestions = [
        suggestion({ id: 's4', data: { url: 'https://example.com/d', edgeDeployed: deployedAt } }),
        suggestion({ id: 's2', data: { url: 'https://example.com/b', edgeDeployed: deployedAt } }),
        suggestion({ id: 's1', data: { url: 'https://example.com/a', edgeDeployed: deployedAt } }),
        suggestion({ id: 's3', data: { url: 'https://example.com/c', edgeDeployed: deployedAt } }),
      ];
      const opportunityById = new Map([[
        'opportunity-1',
        { title: 'Add relevant FAQs', type: 'faq' },
      ]]);

      const result = buildEdgeDeploymentEvents(suggestions, opportunityById);

      expect(result).to.have.lengthOf(1);
      expect(result[0]).to.include({
        eventId: 'edge:opportunity-1:1789740000000',
        source: 'edge',
        opportunityId: 'opportunity-1',
        opportunityTitle: 'Add relevant FAQs',
        opportunityType: 'faq',
        status: 'EDGE_DEPLOYED',
        affectedCount: 4,
        affectedUrlCount: 4,
      });
      expect(result[0].examples.map((item) => item.url)).to.deep.equal([
        'https://example.com/a',
        'https://example.com/b',
        'https://example.com/c',
      ]);
      expect(result[0].changeDetails).to.have.all.keys('source', 'target');
      expect(result[0].changeDetails.target.changes).to.have.lengthOf(3);
      expect(result[0].changeDetails.target.changes[0]).to.deep.equal({
        targetPath: 'https://example.com/a',
        property: 'CONTENT_UPDATE',
      });
    });

    it('counts suggestions and distinct URLs separately and reports MULTIPLE change types', () => {
      const deployedAt = 1789740000000;
      const suggestions = [
        suggestion({ id: 's1', data: { url: 'https://example.com/a', edgeDeployed: deployedAt, contentBefore: 'x' } }),
        suggestion({
          id: 's2', type: 'CODE_CHANGE', data: { url: 'https://example.com/a', edgeDeployed: deployedAt },
        }),
        suggestion({ id: 's3', data: { edgeDeployed: deployedAt } }),
      ];
      const opportunityById = new Map([['opportunity-1', { title: null, type: 'generic-autofix-edge' }]]);

      const [event] = buildEdgeDeploymentEvents(suggestions, opportunityById);

      expect(event).to.include({
        type: 'MULTIPLE',
        affectedCount: 3,
        affectedUrlCount: 1,
        opportunityTitle: null,
      });
      expect(event.examples.map((item) => item.suggestionId)).to.deep.equal(['s1', 's3']);
      expect(event.changeDetails.target.changes).to.deep.equal([
        { targetPath: 'https://example.com/a', property: 'CONTENT_UPDATE', previousValue: 'x' },
        { property: 'CONTENT_UPDATE' },
      ]);
    });

    it('separates different timestamps and opportunities', () => {
      const suggestions = [
        suggestion({ id: 's1', data: { url: 'https://example.com/a', edgeDeployed: 1789740000000 } }),
        suggestion({ id: 's2', data: { url: 'https://example.com/b', edgeDeployed: 1789826400000 } }),
        suggestion({
          id: 's3',
          opportunityId: 'opportunity-2',
          data: { url: 'https://example.com/c', edgeDeployed: 1789740000000 },
        }),
      ];
      const opportunityById = new Map([
        ['opportunity-1', { title: 'A', type: 'faq' }],
        ['opportunity-2', { title: 'B', type: 'summarization' }],
      ]);

      expect(buildEdgeDeploymentEvents(suggestions, opportunityById)).to.have.lengthOf(3);
    });

    it('excludes suggestions without a valid opportunity or timestamp', () => {
      const suggestions = [
        suggestion({ id: 's1', data: { url: 'https://example.com/a' } }),
        suggestion({
          id: 's2',
          opportunityId: 'missing',
          data: { url: 'https://example.com/b', edgeDeployed: 1789740000000 },
        }),
      ];

      expect(buildEdgeDeploymentEvents(suggestions, new Map())).to.deep.equal([]);
    });
  });
});
