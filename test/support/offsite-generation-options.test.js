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
  normalizeOffsiteGenerationData,
  OFFSITE_BRIEF_AUDITS,
  OFFSITE_PLAYBOOKS,
  offsiteGenerationQueuedMessage,
  OffsiteGenerationOptionsError,
} from '../../src/support/offsite-generation-options.js';

describe('Offsite generation option admission', () => {
  const normalize = (data) => normalizeOffsiteGenerationData('cited-analysis', data);

  it('scopes brief admission to the implemented audits and their parent', () => {
    expect(OFFSITE_BRIEF_AUDITS).to.deep.equal([
      'offsite-brand-presence', 'cited-analysis', 'reddit-analysis', 'youtube-analysis',
      'offsite-linkedin-analysis',
    ]);
    expect(Object.isFrozen(OFFSITE_BRIEF_AUDITS)).to.equal(true);
  });

  it('matches the thirteen Mystique admission labels, not evidence eligibility', () => {
    expect(OFFSITE_PLAYBOOKS).to.deep.equal([
      'produce-text', 'produce-image', 'produce-video', 'produce-audio', 'produce-research',
      'produce-ad', 'produce-event', 'engage-publisher', 'engage-creator', 'engage-expert',
      'engage-community', 'update-knowledge', 'update-pdp',
    ]);
    expect(Object.isFrozen(OFFSITE_PLAYBOOKS)).to.equal(true);
  });

  [undefined, {}].forEach((input) => {
    it(`defaults to v2 with 5 recommendations and 8 briefs for ${JSON.stringify(input)}`, () => {
      expect(normalize(input)).to.deep.equal({ output: 'v2', maxRecommendations: 5, maxBriefsPerRecommendation: 8 });
    });
  });

  it('keeps an explicit v1 isolated', () => {
    expect(normalize({ output: 'v1' })).to.deep.equal({ output: 'v1' });
  });

  it('strips malformed v2-only controls and aliases before v1 validation', () => {
    const input = {
      output: 'v1',
      maxRecommendations: 'bad',
      maxBriefsPerRecommendation: false,
      max_recommendations: null,
      max_briefs_per_recommendation: -9,
      playbooks: { bad: true },
      mode: 'existing-mode',
      urlLimit: '5',
      enableBrandProfile: 'false',
    };
    const before = structuredClone(input);
    expect(normalize(input)).to.deep.equal({
      output: 'v1', mode: 'existing-mode', urlLimit: '5', enableBrandProfile: 'false',
    });
    expect(input).to.deep.equal(before);
  });

  it('normalizes JSON and Slack integers without creating an implicit playbook filter', () => {
    expect(normalize('{"output":"v2","maxRecommendations":" 10 ","maxBriefsPerRecommendation":"8"}'))
      .to.deep.equal({ output: 'v2', maxRecommendations: 10, maxBriefsPerRecommendation: 8 });
    expect(normalize({ output: 'v2' }))
      .to.deep.equal({ output: 'v2', maxRecommendations: 5, maxBriefsPerRecommendation: 8 });
  });

  it('rejects malformed v2 controls when output is omitted', () => {
    expect(() => normalize({ maxRecommendations: 'bad' })).to.throw(OffsiteGenerationOptionsError, 'between 1 and 10');
    expect(() => normalize({ max_recommendations: 3 })).to.throw(OffsiteGenerationOptionsError, 'Use maxRecommendations');
    expect(() => normalize({ playbooks: 'unknown' })).to.throw(OffsiteGenerationOptionsError, 'nonempty list');
  });

  it('falls back to the default for the limit that is not supplied', () => {
    expect(normalize({ output: 'v2', maxRecommendations: 2 }))
      .to.deep.equal({ output: 'v2', maxRecommendations: 2, maxBriefsPerRecommendation: 8 });
    expect(normalize({ maxBriefsPerRecommendation: 1 }))
      .to.deep.equal({ output: 'v2', maxRecommendations: 5, maxBriefsPerRecommendation: 1 });
  });

  [null, [], false, 3, '', 'not-json', 'null', '[]', '"text"'].forEach((input) => {
    it(`rejects a non-object audit input ${JSON.stringify(input)}`, () => {
      expect(() => normalize(input)).to.throw(OffsiteGenerationOptionsError, 'JSON object');
    });
  });

  ['', null, false, 'V2', 'briefs', 2].forEach((output) => {
    it(`rejects explicit invalid output ${JSON.stringify(output)}`, () => {
      expect(() => normalize({ output })).to.throw(OffsiteGenerationOptionsError, 'output must be');
    });
  });

  ['maxRecommendations', 'maxBriefsPerRecommendation'].forEach((field) => {
    [0, -1, 11, true, false, null, 1.5, '', '1.5', '3junk', 'Infinity', '1e0', '0x3'].forEach((value) => {
      it(`rejects ${field}=${JSON.stringify(value)} for v2`, () => {
        expect(() => normalize({ output: 'v2', [field]: value }))
          .to.throw(OffsiteGenerationOptionsError, `${field} must be an integer`);
      });
    });
  });

  it('enforces independent brief and recommendation upper bounds', () => {
    expect(() => normalize({ output: 'v2', maxBriefsPerRecommendation: 9 })).to.throw('between 1 and 8');
    expect(normalize({ output: 'v2', maxRecommendations: 1, maxBriefsPerRecommendation: 1 }))
      .to.deep.equal({ output: 'v2', maxRecommendations: 1, maxBriefsPerRecommendation: 1 });
  });

  it('rejects unsupported aliases instead of silently ignoring a v2 limit', () => {
    ['max_recommendations', 'max_briefs_per_recommendation'].forEach((field) => {
      expect(() => normalize({ output: 'v2', [field]: 2 })).to.throw('Use maxRecommendations');
    });
  });

  ['produce-text, produce-video', [' produce-text ', 'produce-video']].forEach((playbooks) => {
    it(`normalizes the explicit playbook filter ${JSON.stringify(playbooks)}`, () => {
      const before = structuredClone(playbooks);
      const data = normalize({ output: 'v2', playbooks });
      expect(data.playbooks).to.deep.equal(['produce-text', 'produce-video']);
      expect(playbooks).to.deep.equal(before);
    });
  });

  [null, [], {}, false, '', 'produce-text,', 'unknown', ['produce-text', 2], [...OFFSITE_PLAYBOOKS, 'produce-text']].forEach((playbooks) => {
    it(`rejects malformed explicit playbooks ${JSON.stringify(playbooks)}`, () => {
      expect(() => normalize({ output: 'v2', playbooks })).to.throw(OffsiteGenerationOptionsError, 'nonempty list');
    });
  });

  it('rejects duplicate labels after trimming', () => {
    expect(() => normalize({ output: 'v2', playbooks: ['produce-text', ' produce-text '] }))
      .to.throw('duplicate labels');
  });

  it('does not gate supported labels by assumed source eligibility', () => {
    expect(normalize({ output: 'v2', playbooks: [...OFFSITE_PLAYBOOKS] }).playbooks)
      .to.deep.equal(OFFSITE_PLAYBOOKS);
  });

  it('rejects Wikipedia briefs without changing its legacy data', () => {
    expect(() => normalizeOffsiteGenerationData('wikipedia-analysis', { output: 'v2' }))
      .to.throw('supported only');
    expect(normalizeOffsiteGenerationData('wikipedia-analysis', { lang: 'de', output: 'v1' }))
      .to.deep.equal({ lang: 'de', output: 'v1' });
  });

  it('describes queued mode and effective controls without promising completion', () => {
    expect(offsiteGenerationQueuedMessage('cited-analysis', 'https://example.com', normalize({ output: 'v1' })))
      .to.equal(':white_check_mark: Queued cited-analysis audit for https://example.com; output:v1 (strategic recommendations).');
    const message = offsiteGenerationQueuedMessage('reddit-analysis', 'https://example.com', normalize({ output: 'v2' }));
    expect(message).to.include('actionable briefs requested');
    expect(message).to.include('maxRecommendations:5; maxBriefsPerRecommendation:8; playbooks:all eligible');
    expect(offsiteGenerationQueuedMessage('youtube-analysis', 'https://example.com', normalize({ output: 'v2', playbooks: ['produce-video'] })))
      .to.include('playbooks:produce-video');
  });
});
