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

import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';

use(sinonChai);

describe('serenity flat-fence-metrics', () => {
  it('emits FlatFenceRefused dimensioned by surface in the Mysticat/SerenityFence namespace', async () => {
    const emitMetric = sinon.stub();
    const { recordFlatFenceRefused } = await esmock('../../../src/support/serenity/flat-fence-metrics.js', {
      '../../../src/support/metrics-emf.js': {
        emitMetric,
        resolveEnvironment: () => 'dev',
      },
    });

    recordFlatFenceRefused('elements');

    expect(emitMetric).to.have.been.calledOnceWithExactly(
      { name: 'FlatFenceRefused', dimensions: { Surface: 'elements' } },
      { environment: 'dev', namespace: 'Mysticat/SerenityFence' },
    );
  });
});
