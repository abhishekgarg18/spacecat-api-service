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

import { DIMENSION, normalizeTagName } from './prompt-tags.js';

/** Compatibility reason for sibling paths that collide after {@link tagNameMatchKey}. */
export const AMBIGUOUS_PATH = 'ambiguousPath';

/**
 * Case- and compatibility-folded comparison key for one tag name. The
 * classifier keys sibling paths with it to detect `ambiguousPath`. Callers use
 * it in two ways:
 * - The key alone (see {@link hasSameTagMatchKey}): the CSV import resolves
 *   with it, and create refuses a request (409) when two or more siblings
 *   already share it.
 * - {@link isEquivalentTagName} also compares the key after
 *   {@link normalizeTagName}. Create and rename resolve and detect collisions
 *   with it, so legacy spellings such as "Young/Drivers" count as well.
 *
 * @param {unknown} name
 * @returns {string}
 */
export function tagNameMatchKey(name) {
  return String(name).normalize('NFKC').toLowerCase();
}

/**
 * Whether a stored sibling name and `name` share a {@link tagNameMatchKey}:
 * the exact fold the classifier uses for `ambiguousPath`, with no
 * {@link normalizeTagName} pass. The CSV import resolves with it, so a row only
 * reuses a sibling the classifier would already pair with it, and "Running
 * Shoes" still gets its own tag beside a stored "Running:Shoes".
 *
 * @param {unknown} storedName - a tag name as stored upstream.
 * @param {string} name - a canonical (already normalized) tag name.
 * @returns {boolean}
 */
export function hasSameTagMatchKey(storedName, name) {
  return storedName != null && tagNameMatchKey(storedName) === tagNameMatchKey(name);
}

/**
 * Whether a stored sibling name already denotes the canonical `name`: they
 * share a {@link tagNameMatchKey}, or do so after {@link normalizeTagName}.
 * Brand Management create and rename use it, so they neither make an
 * `ambiguousPath` pair nor a second tag for a legacy spelling such as
 * "Young/Drivers". The first test keeps compatibility forms that
 * `normalizeTagName` strips, such as fullwidth digits, equivalent.
 *
 * @param {unknown} storedName - a tag name as stored upstream.
 * @param {string} name - a canonical (already normalized) tag name.
 * @returns {boolean}
 */
export function isEquivalentTagName(storedName, name) {
  return hasSameTagMatchKey(storedName, name)
    || tagNameMatchKey(normalizeTagName(String(storedName ?? ''))) === tagNameMatchKey(name);
}

/**
 * Whether a classified tag may itself be renamed, re-parented, or deleted.
 * An `ambiguousPath` tag stays read-only for prompt assignment and filtering,
 * but renaming or deleting one variant is the only way to clear the ambiguity,
 * so those mutations stay open. Other read-only reasons remain blocked.
 *
 * @param {any} item - a classified tag, or undefined.
 * @returns {boolean}
 */
export function isMutableTagTarget(item) {
  return item?.compatibility?.state !== 'readOnly'
    || item.compatibility.reason === AMBIGUOUS_PATH;
}

/**
 * Decorates tag rows with one shared compatibility decision. `items` must be
 * the complete sibling context for an endpoint whenever ambiguous paths matter.
 *
 * @param {Array<any>} items
 * @returns {Array<any>}
 */
export function classifyTagCompatibility(items) {
  const counts = new Map();
  const pathOf = (item) => item.fullPath
    ?? [...(item.path ?? []), { id: item.id ?? '', name: item.name }];
  for (const item of items) {
    const key = pathOf(item).map((part) => tagNameMatchKey(part.name)).join('__');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return items.map((item) => {
    const path = pathOf(item);
    const rootName = path[0]?.name ?? item.name;
    const key = path.map((part) => tagNameMatchKey(part.name)).join('__');
    let reason = null;
    if (rootName.toLowerCase() === DIMENSION.TAG && rootName !== DIMENSION.TAG) {
      reason = 'caseVariantRoot';
    } else if (path.some((part) => String(part.name).includes(':') || String(part.name).includes('__'))) {
      reason = 'separatorInName';
    } else if ((counts.get(key) ?? 0) > 1) {
      reason = AMBIGUOUS_PATH;
    }
    return { ...item, compatibility: { state: reason ? 'readOnly' : 'canonical', reason } };
  });
}
