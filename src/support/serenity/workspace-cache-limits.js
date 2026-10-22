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

// @ts-check

// Shared by workspace-resolver.js and serenity-active.js. Lives apart so the
// resolver can call isSerenityActiveForBrand (the flat-mode fence) without an
// import cycle.

// Brand-subworkspace positive TTL is deliberately short. A brand's mode can
// flip at runtime (activate binds a sub-workspace; deactivate clears it), and
// the caches are process-local: clearBrandWorkspaceCache() only evicts the
// calling Lambda container, so every OTHER warm container keeps routing the
// brand in its stale mode until its own entry expires. Bounding the positive
// TTL to a few seconds caps that cross-instance staleness window. The flips are
// rare and low-QPS, so the extra reads are negligible.
export const BRAND_CACHE_TTL_MS = 10 * 1000; // 10 seconds
export const MAX_ENTRIES = 1024;
