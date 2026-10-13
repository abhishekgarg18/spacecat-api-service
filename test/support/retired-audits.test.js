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
import { RETIRED_AUDITS, isRetiredAudit } from '../../src/support/retired-audits.js';

describe('retired-audits', () => {
  it('flags every retired V1 audit', () => {
    RETIRED_AUDITS.forEach((auditType) => expect(isRetiredAudit(auditType)).to.equal(true));
  });

  it('does not flag active audits', () => {
    expect(isRetiredAudit('cwv')).to.equal(false);
    expect(isRetiredAudit(undefined)).to.equal(false);
  });

  it('is immutable', () => {
    expect(Object.isFrozen(RETIRED_AUDITS)).to.equal(true);
  });
});
