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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';

import {
  getBrandById, REVIEW_CANDIDATE_SOURCES, REVIEWABLE_STATUSES,
} from './brands-storage.js';
import { getBrandContextDetails } from './brand-context-details.js';
import { getBrandContextText } from './brand-context-text.js';
import { createWriterPostgrestClient } from './data-access.js';
import { isServicePrincipal } from './prompts-storage.js';
import { resolveCallerImsUserId } from './utils.js';

const SECTION_EDITS_TABLE = 'brand_section_edits';
const SECTION_EDITS_CONFLICT = 'brand_id,section';
const SECTION_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9.]{0,63}$/;
const SECTION_IO_BUDGET_MS = 2000;

const DERIVED_ATTRIBUTES = new Set([
  'id', 'createdAt', 'createdBy', 'updatedAt', 'updatedBy', 'siteId', 'type', 'onboarded',
]);

/**
 * @typedef {object} SectionKey
 * @property {string[]} fields
 * @property {string} reader
 * @property {(source: any) => any} project
 */

/** @param {string} field @returns {SectionKey} */
const brandField = (field) => ({
  fields: [field],
  reader: 'brand',
  project: (brand) => brand?.[field],
});

/** @type {Readonly<Record<string, SectionKey>>} */
export const SECTION_KEYS = Object.freeze({
  name: brandField('name'),
  vertical: brandField('vertical'),
  description: brandField('description'),
  baseSiteId: brandField('baseSiteId'),
  region: brandField('region'),
  mentionSentimentGuidance: brandField('mentionSentimentGuidance'),
  businessGoals: brandField('businessGoals'),
  brandAliases: brandField('brandAliases'),
  competitors: brandField('competitors'),
  relatedBrands: brandField('relatedBrands'),
  urls: brandField('urls'),
  socialAccounts: brandField('socialAccounts'),
  earnedContent: brandField('earnedContent'),
  // A legacy DB trigger copies brands.brand_context into the approved text, so the approved
  // text is what a customer edit of either body field changes. A dismissed suggestion is not.
  brandContextText: {
    fields: ['brandContext', 'brandContextStatus'],
    reader: 'text',
    project: (dto) => (dto ? dto.approved.text : null),
  },
});

export const SERENITY_SECTION_KEYS = Object.freeze({
  markets: 'serenity.markets',
  categories: 'serenity.categories',
  tags: 'serenity.tags',
});

/** @typedef {{organizationId: string, brandId: string, postgrestClient: any}} ReaderParams */

/** @type {Record<string, (params: ReaderParams) => Promise<any>>} */
const READERS = {
  brand: ({ organizationId, brandId, postgrestClient }) => getBrandById(
    organizationId,
    brandId,
    postgrestClient,
  ),
  text: ({ organizationId, brandId, postgrestClient }) => getBrandContextText(
    organizationId,
    brandId,
    postgrestClient,
  ),
};

const loggerOf = (context) => context?.log || console;

/**
 * The person's IMS user id, the same id prompt authorship stores, so
 * `/organizations/{id}/userDetails` can resolve it to a name. Null for service principals.
 * @returns {string|null}
 */
function sectionEditorId(context) {
  const authInfo = context?.attributes?.authInfo;
  if (!authInfo || isServicePrincipal(authInfo)) {
    return null;
  }
  return resolveCallerImsUserId(context);
}

function canonicalize(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        const canonical = canonicalize(item);
        return { canonical, json: String(JSON.stringify(canonical)) };
      })
      .sort((a, b) => (a.json < b.json ? -1 : Number(a.json > b.json)))
      .map(({ canonical }) => canonical);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value)
      .filter((key) => !DERIVED_ATTRIBUTES.has(key))
      .sort()
      .map((key) => [key, canonicalize(value[key])]));
  }
  return value;
}

const fingerprint = (value) => JSON.stringify(canonicalize(value));

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} budgetMs
 * @param {string} [step]
 * @returns {Promise<T>}
 */
async function withinBudget(promise, budgetMs, step = 'section read') {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${step} exceeded its ${budgetMs} ms budget`)),
      budgetMs,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @returns {Promise<Map<string, string|undefined>>}
 */
async function readSnapshot(keys, params, budgetMs) {
  const readers = [...new Set(keys.map((key) => SECTION_KEYS[key].reader))];
  const results = await withinBudget(
    Promise.all(readers.map((reader) => READERS[reader](params))),
    budgetMs,
  );
  const sources = new Map(readers.map((reader, index) => [reader, results[index]]));
  return new Map(keys.map((key) => {
    const { reader, project } = SECTION_KEYS[key];
    return [key, fingerprint(project(sources.get(reader)))];
  }));
}

async function upsertSectionEdits({
  organizationId, brandId, sections, updatedBy, postgrestClient, budgetMs,
}) {
  const rows = sections.map((section) => ({
    organization_id: organizationId,
    brand_id: brandId,
    section,
    updated_by: updatedBy,
  }));
  const { error } = await withinBudget(
    postgrestClient
      .from(SECTION_EDITS_TABLE)
      .upsert(rows, { onConflict: SECTION_EDITS_CONFLICT }),
    budgetMs,
    'section-edit upsert',
  );
  if (error) {
    throw new Error(`Failed to stamp section edits: ${error.message}`);
  }
}

/**
 * @param {object|null|undefined} body
 * @returns {string[]}
 */
export function sectionKeysForBody(body) {
  return Object.entries(SECTION_KEYS)
    .filter(([, { fields }]) => fields.some((field) => body?.[field] !== undefined))
    .map(([key]) => key);
}

const NO_OP_TRACKER = Object.freeze({ commit: async () => {} });

/**
 * @template T
 * @param {object} context
 * @param {object} params
 * @param {string} params.organizationId
 * @param {string} params.brandId
 * @param {string[]} params.keys
 * @param {object} params.postgrestClient
 * @param {() => Promise<T>} params.readBefore
 * @param {(before: T, ...args: any[]) => Promise<string[]>} params.changedKeys
 * @param {number} params.budgetMs
 * @returns {Promise<{commit: (...args: any[]) => Promise<void>}>}
 */
async function trackChanges(context, {
  organizationId, brandId, keys, postgrestClient, readBefore, changedKeys, budgetMs,
}) {
  const updatedBy = sectionEditorId(context);
  if (!updatedBy || keys.length === 0) {
    return NO_OP_TRACKER;
  }
  const log = loggerOf(context);
  const logFailure = (phase, error) => log.warn('brand-section-edits: section edits not stamped', {
    phase, organizationId, brandId, keys, error: error?.message,
  });

  /** @type {T} */
  let before;
  try {
    before = await readBefore();
  } catch (error) {
    logFailure('before-read', error);
    return NO_OP_TRACKER;
  }

  return {
    commit: async (...args) => {
      try {
        const sections = await changedKeys(before, ...args);
        if (sections.length > 0) {
          await upsertSectionEdits({
            organizationId, brandId, sections, updatedBy, postgrestClient, budgetMs,
          });
        }
      } catch (error) {
        logFailure('commit', error);
      }
    },
  };
}

/**
 * @param {object} context
 * @param {object} params
 * @param {string} params.organizationId
 * @param {string} params.brandId
 * @param {string[]} params.keys
 * @param {object} params.postgrestClient
 * @param {object} [options]
 * @param {number} [options.budgetMs]
 * @returns {Promise<{commit: () => Promise<void>}>}
 */
export async function trackSectionEdits(context, {
  organizationId, brandId, keys, postgrestClient,
}, { budgetMs = SECTION_IO_BUDGET_MS } = {}) {
  const tracked = [...new Set(keys || [])].filter((key) => Object.hasOwn(SECTION_KEYS, key));
  const params = { organizationId, brandId, postgrestClient };
  const read = () => readSnapshot(tracked, params, budgetMs);
  return trackChanges(context, {
    organizationId,
    brandId,
    budgetMs,
    keys: tracked,
    postgrestClient,
    readBefore: read,
    changedKeys: async (before) => {
      const after = await read();
      return tracked.filter((key) => before.get(key) !== after.get(key));
    },
  });
}

const DETAILS_FIELD_SECTIONS = new Set(['profile']);
const DETAILS_LIST_SECTIONS = new Set(['aliases', 'buyerPersonas', 'businessGoals']);
const detailsKey = (section) => `details.${section}`;
const activeOnly = (entry) => (entry?.status === 'active' ? entry : null);
const personaName = (name) => String(name).trim().toLowerCase();

/**
 * @typedef {object} FieldSelector
 * @property {string} section
 * @property {string} field
 */

/**
 * @typedef {object} ItemSelector
 * @property {string} section
 * @property {string} [id]
 * @property {string} [name]
 */

/**
 * @typedef {object} ResultItem
 * @property {string} section
 * @property {string} [id]
 * @property {string} [currentId]
 */

/**
 * @param {object} context
 * @param {object} params
 * @param {string} params.organizationId
 * @param {string} params.brandId
 * @param {object} params.postgrestClient
 * @param {FieldSelector[]} [params.fields]
 * @param {ItemSelector[]} [params.items]
 * @param {object} [options]
 * @param {number} [options.budgetMs]
 * @returns {Promise<{commit: (resultItems?: ResultItem[]) => Promise<void>}>}
 */
export async function trackBrandContextEdits(context, {
  organizationId, brandId, postgrestClient, fields = [], items = [],
}, { budgetMs = SECTION_IO_BUDGET_MS } = {}) {
  const fieldSelectors = (fields || [])
    .filter((selector) => DETAILS_FIELD_SECTIONS.has(selector?.section) && hasText(selector.field));
  const itemSelectors = (items || [])
    .filter((selector) => DETAILS_LIST_SECTIONS.has(selector?.section));
  const sections = [...new Set([...fieldSelectors, ...itemSelectors]
    .map(({ section }) => section))];

  const read = async () => {
    const details = await withinBudget(
      getBrandContextDetails(organizationId, brandId, postgrestClient, sections),
      budgetMs,
    );
    return details?.sections ?? {};
  };

  const project = (source, section, resultItems) => {
    if (DETAILS_FIELD_SECTIONS.has(section)) {
      return fieldSelectors
        .filter((selector) => selector.section === section)
        .map(({ field }) => ({
          field, value: activeOnly(source[section]?.fields?.[field])?.value ?? null,
        }));
    }
    const list = Array.isArray(source[section]) ? source[section] : [];
    const ids = new Set([
      ...itemSelectors.filter((selector) => selector.section === section).map(({ id }) => id),
      ...resultItems.filter((item) => item?.section === section)
        .flatMap(({ id, currentId }) => [id, currentId]),
    ].filter(hasText));
    const names = new Set(itemSelectors
      .filter((selector) => selector.section === section)
      .flatMap(({ name }) => (typeof name === 'string' && hasText(name) ? [personaName(name)] : [])));
    return {
      ids: [...ids].map((ref) => ({
        ref, item: activeOnly(list.find((item) => item.id === ref)),
      })),
      names: [...names].map((ref) => ({
        ref,
        items: list.filter((item) => activeOnly(item) && hasText(item.name)
          && personaName(item.name) === ref),
      })),
    };
  };

  return trackChanges(context, {
    organizationId,
    brandId,
    budgetMs,
    keys: sections.map(detailsKey),
    postgrestClient,
    readBefore: read,
    changedKeys: async (before, resultItems = []) => {
      const after = await read();
      const reported = Array.isArray(resultItems) ? resultItems : [];
      return sections
        .filter((section) => fingerprint(project(before, section, reported))
          !== fingerprint(project(after, section, reported)))
        .map(detailsKey);
    },
  });
}

const LEGACY_PROFILE_FIELDS = Object.freeze({
  key_products: 'discoveredProducts',
  brand_voice: 'brandVoiceAttributes',
  certifications: 'certifications',
  support_channels: 'supportChannels',
  brand_tagline: 'brandTagline',
  mission_statement: 'missionStatement',
  sustainability_posture: 'sustainabilityPosture',
});

/**
 * @param {object|null|undefined} fields
 * @returns {{fields: FieldSelector[], items: ItemSelector[]}}
 */
export function legacyProfileSelectors(fields) {
  const personas = fields?.buyer_personas;
  const names = [
    ...(Array.isArray(personas?.upsert) ? personas.upsert.map((persona) => persona?.name) : []),
    ...(Array.isArray(personas?.remove) ? personas.remove : []),
  ].filter(hasText);
  return {
    fields: Object.keys(fields || {})
      .filter((key) => Object.hasOwn(LEGACY_PROFILE_FIELDS, key))
      .map((key) => ({ section: 'profile', field: LEGACY_PROFILE_FIELDS[key] })),
    items: names.map((name) => ({ section: 'buyerPersonas', name })),
  };
}

/**
 * @param {object} context
 * @param {object} params
 * @param {string} params.organizationId
 * @param {string} params.brandId
 * @param {string} params.section
 * @param {string} params.value
 * @param {object} params.postgrestClient
 * @param {object} [options]
 * @param {number} [options.budgetMs]
 * @returns {Promise<{commit: (updated?: {status?: string}|null) => Promise<void>}>}
 */
export async function trackReviewStatusEdit(context, {
  organizationId, brandId, section, value, postgrestClient,
}, { budgetMs = SECTION_IO_BUDGET_MS } = {}) {
  if (!Object.hasOwn(REVIEW_CANDIDATE_SOURCES, section)) {
    return NO_OP_TRACKER;
  }
  const { table, keyColumn } = REVIEW_CANDIDATE_SOURCES[section];
  return trackChanges(context, {
    organizationId,
    brandId,
    budgetMs,
    keys: [section],
    postgrestClient,
    readBefore: async () => {
      const { data, error } = await withinBudget(
        postgrestClient
          .from(table)
          .select('status')
          .eq('brand_id', brandId)
          .eq(keyColumn, value)
          .neq('source', 'customer')
          .in('status', REVIEWABLE_STATUSES)
          .maybeSingle(),
        budgetMs,
      );
      if (error) {
        throw new Error(`Failed to read review status: ${error.message}`);
      }
      return data?.status ?? null;
    },
    changedKeys: async (beforeStatus, updated) => (
      updated && typeof updated === 'object'
        && (updated.status === 'active') !== (beforeStatus === 'active') ? [section] : []
    ),
  });
}

/**
 * @param {object} context
 * @param {object} params
 * @param {string} params.organizationId
 * @param {string} params.brandId
 * @param {string[]} params.keys
 * @param {object} [params.postgrestClient]
 * @param {object} [options]
 * @param {number} [options.budgetMs]
 * @returns {Promise<void>}
 */
export async function stampSectionEdits(context, {
  organizationId, brandId, keys, postgrestClient,
}, { budgetMs = SECTION_IO_BUDGET_MS } = {}) {
  const updatedBy = sectionEditorId(context);
  const sections = [...new Set(keys || [])];
  if (!updatedBy || sections.length === 0) {
    return;
  }
  const log = loggerOf(context);
  try {
    if (!sections.every((key) => typeof key === 'string' && SECTION_KEY_PATTERN.test(key))) {
      throw new Error('invalid section key');
    }
    await upsertSectionEdits({
      organizationId,
      brandId,
      sections,
      updatedBy,
      postgrestClient: postgrestClient ?? createWriterPostgrestClient(context, log),
      budgetMs,
    });
  } catch (error) {
    log.warn('brand-section-edits: section edits not stamped', {
      phase: 'stamp', organizationId, brandId, keys: sections, error: error?.message,
    });
  }
}
