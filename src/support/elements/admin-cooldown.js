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

export function createAdminCooldown() {
  const deadlines = new Map();
  return {
    remainingMs(principal) {
      const remaining = (deadlines.get(principal) || 0) - Date.now();
      if (remaining <= 0) {
        deadlines.delete(principal);
        return 0;
      }
      return remaining;
    },
    block(principal, delayMs) {
      deadlines.set(principal, Math.max(
        deadlines.get(principal) || 0,
        Date.now() + delayMs,
      ));
    },
  };
}

// Shared by transports in this execution environment only, never across Lambdas.
export default createAdminCooldown();
