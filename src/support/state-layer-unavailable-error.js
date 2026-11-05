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

// A separate module only because the repo's lint rule allows one class per file
// (max-classes-per-file).

/**
 * Thrown when a capability decision needs the FACS state layer and it cannot be read.
 * Callers MUST fail closed (503), never treat the outage as a grant.
 */
export class StateLayerUnavailableError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'StateLayerUnavailableError';
  }
}
