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

/**
 * Brand Context details (LLMO-9462): every value a Unified Brand Context run stores in the
 * brand_context_* tables, with its source and review status, and the customer edits of them
 * through wrpc_edit_brand_context (mysticat-data-service).
 */

import { isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';

import { ErrorWithStatusCode } from './utils.js';

export const BRAND_CONTEXT_EDIT_REJECTED_CODE = 'brand_context_edit_rejected';
export const BRAND_CONTEXT_EDIT_UNAVAILABLE_CODE = 'brand_context_edit_unavailable';
export const BRAND_CONTEXT_EDIT_BUSY_CODE = 'brand_context_edit_busy';
export const BRAND_CONTEXT_EDIT_CONFLICT_CODE = 'brand_context_edit_conflict';

export const BRAND_CONTEXT_REVIEW_STATUSES = ['active', 'ignored', 'deleted'];
export const MAX_BRAND_CONTEXT_CHANGES = 200;
// Serialized JSON characters. One value fits the largest column (generated template text,
// 100,000 characters); the total bounds how long one edit holds the brand's locks.
export const MAX_BRAND_CONTEXT_VALUE_SIZE = 200_000;
export const MAX_BRAND_CONTEXT_VALUES_TOTAL_SIZE = 1_000_000;
// Retryable: lock wait timeout, serialization failure, deadlock.
const BUSY_SQLSTATES = new Set(['55P03', '40001', '40P01']);

// Rows a customer deleted (or renamed) and rows a later run dropped stay in the tables for
// history; they are not part of the brand context.
const HIDDEN_STATUSES = new Set(['deleted', 'expired']);
const ROW_KEYS = new Set(['organization_id', 'brand_id']);
// Columns the database owns. wrpc_edit_brand_context binds them itself; a caller never sets them.
const RESERVED_KEYS = new Set(['id', 'organizationId', 'brandId', 'createdAt', 'createdBy', 'updatedAt', 'updatedBy']);
const CAMEL_NAME = /^[a-z][a-zA-Z0-9]*$/;

const toCamel = (name) => name.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
const toSnake = (name) => name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const asArray = (value) => {
  if (Array.isArray(value)) {
    return value;
  }
  return value ? [value] : [];
};
const first = (value) => asArray(value)[0] ?? null;
const byPosition = (a, b) => (a.position ?? 0) - (b.position ?? 0)
  || String(a.id).localeCompare(String(b.id));

function camelRow(row) {
  return Object.fromEntries(
    Object.entries(row)
      .filter(([key]) => !ROW_KEYS.has(key))
      .map(([key, value]) => [toCamel(key), value]),
  );
}

function listItems(rows) {
  return asArray(rows)
    .filter((row) => !HIDDEN_STATUSES.has(row.status))
    .sort(byPosition)
    .map(camelRow);
}

const listSection = (table, nested = '') => ({
  kind: 'list',
  embeds: [`%s:${table}(*${nested})`],
});

// Section name (camelCase, as in the API) → how it is read. Editable sections use the
// snake_case name in wrpc_edit_brand_context.
const SECTIONS = {
  profile: {
    kind: 'scalar',
    embeds: ['%s:brand_context_profiles(*)'],
    metadata: ['agent_version', 'enrichment_version', 'last_enriched_at', 'origin', 'status'],
    exclude: ['id'],
  },
  identity: {
    kind: 'scalar', embeds: ['%s:brand_context_identity(*)'], metadata: [], exclude: ['id'],
  },
  generatedTemplate: {
    kind: 'scalar',
    embeds: ['%s:brand_context_generated_template(*)'],
    metadata: ['template_status', 'is_regulated', 'is_estimated', 'input_fingerprint',
      'web_text_omitted', 'generated_at'],
    // The approved Brand Context and its review state belong to .../brand-context/text.
    exclude: ['id', 'approved_text', 'approved_at', 'approved_by', 'approved_source',
      'reviewed_fingerprint', 'reviewed_at'],
    // A row that only holds the approved text has no generated template yet.
    nullWhenEmpty: true,
  },
  industry: {
    kind: 'industry',
    embeds: ['industries:brand_context_industries(*,industry:brand_context_industry_catalog(*))'],
  },
  aliases: listSection('brand_context_aliases'),
  secondaryIndustries: listSection('brand_context_secondary_industries'),
  productLines: listSection(
    'brand_context_product_lines',
    ',topics:brand_context_product_line_topics(*)',
  ),
  productLineCompetitors: listSection('brand_context_product_line_competitors'),
  associatedBrands: listSection('brand_context_associated_brands'),
  buyerPersonas: listSection('brand_context_buyer_personas'),
  focusAreas: listSection('brand_context_focus_areas'),
  businessGoals: listSection('brand_context_business_goals'),
  templateOfferings: listSection('brand_context_template_offerings'),
  templateAudiences: listSection('brand_context_template_audiences'),
  templateGoals: listSection('brand_context_template_goals'),
  relatedBrands: listSection(
    'brand_context_related_brands',
    ',urls:brand_context_related_brand_urls(*)',
  ),
  serenity: {
    kind: 'serenity',
    embeds: [
      'serenity:brand_context_serenity(*)',
      'serenity_markets:brand_context_serenity_markets(*)',
      'serenity_competitors:brand_context_serenity_competitors(*)',
      'serenity_products:brand_context_serenity_products(*)',
    ],
  },
  experienceContext: {
    kind: 'experienceContext',
    embeds: [
      'experience_context:brand_context_experience_context(*)',
      'experience_context_rules:brand_context_experience_context_rules(*)',
      'experience_context_profile_items:brand_context_experience_context_profile_items(*)',
    ],
  },
  sourceUrls: { kind: 'sourceUrls', embeds: ['source_urls:brand_context_source_urls(*)'] },
  facts: {
    kind: 'facts',
    embeds: [
      'facts:brand_context_fact_lineage(*)',
      'field_lineage:brand_context_field_lineage(*)',
      'references:brand_context_references(*)',
    ],
  },
};

export const BRAND_CONTEXT_SECTIONS = Object.keys(SECTIONS);

const FIELD_SECTIONS = new Set(['profile', 'identity', 'generatedTemplate', 'industry']);
const ITEM_SECTIONS = new Set([
  ...BRAND_CONTEXT_SECTIONS.filter((name) => SECTIONS[name].kind === 'list'),
  'productLineTopics',
]);
const READ_SECTION_OF = { productLineTopics: 'productLines' };

/**
 * Parses the `sections` query parameter (comma-separated camelCase names).
 * @returns {{ sections?: string[], error?: string }} every section when the value is empty.
 */
export function parseBrandContextSections(value) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return { sections: BRAND_CONTEXT_SECTIONS };
  }
  const names = [...new Set(String(value).split(',').map((name) => name.trim()).filter(Boolean))];
  const unknown = names.filter((name) => !Object.hasOwn(SECTIONS, name));
  if (unknown.length > 0 || names.length === 0) {
    return { error: `Unknown brand context section. Valid sections: ${BRAND_CONTEXT_SECTIONS.join(', ')}` };
  }
  return { sections: names };
}

/** The PostgREST select on `brands` that embeds the given sections. */
export function buildBrandContextSelect(sections) {
  const embeds = new Set(['id', 'status']);
  const needsFieldStatus = sections.some((name) => FIELD_SECTIONS.has(name));
  if (needsFieldStatus) {
    embeds.add('field_status:brand_context_field_status(*)');
  }
  for (const name of sections) {
    for (const embed of SECTIONS[name].embeds) {
      embeds.add(embed.replace('%s', toSnake(name)));
    }
  }
  return [...embeds].join(',');
}

const HIDDEN_STATUS_LIST = `(${[...HIDDEN_STATUSES].join(',')})`;

// Embed filters that keep deleted and expired history out of the response.
function hiddenStatusPaths(sections) {
  return sections.flatMap((name) => {
    if (SECTIONS[name].kind !== 'list') {
      return [];
    }
    const embed = toSnake(name);
    return name === 'productLines' ? [`${embed}.status`, `${embed}.topics.status`] : [`${embed}.status`];
  });
}

function fieldStatusOf(row, section) {
  return asArray(row.field_status)
    .filter((status) => status.section === section)
    .reduce((acc, status) => ({ ...acc, [status.field]: status }), {});
}

// A field with no review row yet has not been reviewed: pending, source unknown.
const reviewOf = (status) => ({ source: status?.source ?? null, status: status?.status ?? 'pending' });

function mapScalar(name, def, row) {
  const data = first(row[toSnake(name)]);
  if (!data) {
    return null;
  }
  const statuses = fieldStatusOf(row, toSnake(name));
  const skip = new Set([...ROW_KEYS, ...def.metadata, ...def.exclude,
    'created_at', 'created_by', 'updated_at', 'updated_by']);
  const fields = {};
  for (const [key, value] of Object.entries(data)) {
    if (!skip.has(key)) {
      fields[toCamel(key)] = { value, ...reviewOf(statuses[key]) };
    }
  }
  const metadata = Object.fromEntries(def.metadata.map((key) => [toCamel(key), data[key] ?? null]));
  if (def.nullWhenEmpty && Object.values(metadata).every((value) => value === null)
    && Object.values(fields).every(({ value }) => value === null
      || (Array.isArray(value) && value.length === 0))) {
    return null;
  }
  return {
    fields, metadata, updatedAt: data.updated_at ?? null, updatedBy: data.updated_by ?? null,
  };
}

function mapIndustry(row) {
  const classifications = asArray(row.industries)
    .filter((link) => link.industry)
    .sort((a, b) => Number(b.is_primary) - Number(a.is_primary))
    .map((link) => ({
      sector: link.industry.sector,
      industryGroup: link.industry.industry_group,
      industry: link.industry.industry,
      subIndustry: link.industry.sub_industry,
      isPrimary: Boolean(link.is_primary),
      origin: link.origin ?? null,
    }));
  const status = fieldStatusOf(row, 'industry').gics_classifications;
  return { fields: { gicsClassifications: { value: classifications, ...reviewOf(status) } } };
}

function mapList(name, row) {
  const items = listItems(row[toSnake(name)]);
  if (name === 'productLines') {
    return items.map((item) => ({ ...item, topics: listItems(item.topics) }));
  }
  if (name === 'relatedBrands') {
    return items.map((item) => ({ ...item, urls: asArray(item.urls).map(camelRow) }));
  }
  return items;
}

const rowsOf = (rows) => asArray(rows).sort(byPosition).map(camelRow);

function mapSerenity(row) {
  const data = first(row.serenity);
  return {
    ...(data ? camelRow(data) : {}),
    markets: rowsOf(row.serenity_markets),
    competitors: rowsOf(row.serenity_competitors),
    products: rowsOf(row.serenity_products),
  };
}

function mapExperienceContext(row) {
  const data = first(row.experience_context);
  if (!data) {
    return null;
  }
  return {
    ...camelRow(data),
    rules: rowsOf(row.experience_context_rules),
    profileItems: rowsOf(row.experience_context_profile_items),
  };
}

function mapFacts(row) {
  const group = (rows) => asArray(rows).reduce((acc, item) => {
    (acc[item.fact_key] ||= []).push(item);
    return acc;
  }, {});
  const fields = group(row.field_lineage);
  const references = group(row.references);
  return asArray(row.facts)
    .sort((a, b) => String(a.fact_key).localeCompare(String(b.fact_key)))
    .map((fact) => ({
      ...camelRow(fact),
      fields: (fields[fact.fact_key] || []).map(({ fact_key: _, ...item }) => camelRow(item)),
      references: (references[fact.fact_key] || [])
        .sort(byPosition)
        .map(({ fact_key: _, ...item }) => camelRow(item)),
    }));
}

/** Maps one embedded `brands` row to the API sections. */
export function mapBrandContextDetails(row, sections) {
  const result = {};
  for (const name of sections) {
    const def = SECTIONS[name];
    switch (def.kind) {
      case 'scalar':
        result[name] = mapScalar(name, def, row);
        break;
      case 'industry':
        result[name] = mapIndustry(row);
        break;
      case 'list':
        result[name] = mapList(name, row);
        break;
      case 'serenity':
        result[name] = mapSerenity(row);
        break;
      case 'experienceContext':
        result[name] = mapExperienceContext(row);
        break;
      case 'sourceUrls':
        result[name] = rowsOf(row.source_urls);
        break;
      default:
        result[name] = mapFacts(row);
    }
  }
  return result;
}

/**
 * Reads the given Brand Context sections of one brand in one request.
 * @returns {Promise<{brandId: string, sections: object} | null>} null when the brand is not
 *   in the organization or is deleted.
 */
export async function getBrandContextDetails(organizationId, brandId, postgrestClient, sections) {
  if (!postgrestClient?.from) {
    throw new Error('PostgREST client is required');
  }
  let query = postgrestClient
    .from('brands')
    .select(buildBrandContextSelect(sections))
    .eq('organization_id', organizationId)
    .eq('id', brandId);
  // Filter on the embeds, not the brand, so a brand whose items are all hidden still returns.
  for (const path of hiddenStatusPaths(sections)) {
    query = query.not(path, 'in', HIDDEN_STATUS_LIST);
  }
  const { data, error } = await query.maybeSingle();
  if (error) {
    throw new Error(`Failed to read brand context details: ${error.message}`);
  }
  if (!data || data.status === 'deleted') {
    return null;
  }
  return { brandId: data.id, sections: mapBrandContextDetails(data, sections) };
}

function checkKeys(change, allowed, label) {
  if (!isPlainObject(change)) {
    return `Each ${label} must be an object`;
  }
  const extra = Object.keys(change).filter((key) => !allowed.includes(key));
  return extra.length > 0 ? `Unknown ${label} key: ${extra.join(', ')}` : null;
}

function checkStatus(change) {
  if (change.status !== undefined && !BRAND_CONTEXT_REVIEW_STATUSES.includes(change.status)) {
    return `status must be one of: ${BRAND_CONTEXT_REVIEW_STATUSES.join(', ')}`;
  }
  return null;
}

function snakeValues(values) {
  if (!isPlainObject(values) || Object.keys(values).length === 0) {
    return { error: 'values must be a non-empty object' };
  }
  const keys = Object.keys(values);
  const invalid = keys.filter((key) => !CAMEL_NAME.test(key));
  if (invalid.length > 0) {
    return { error: 'values keys must be camelCase field names' };
  }
  if (keys.some((key) => RESERVED_KEYS.has(key))) {
    return { error: `values keys must not include: ${[...RESERVED_KEYS].join(', ')}` };
  }
  return { values: Object.fromEntries(keys.map((key) => [toSnake(key), values[key]])) };
}

function parseItem(change) {
  const error = checkKeys(change, ['section', 'id', 'status', 'values'], 'item change')
    || (!ITEM_SECTIONS.has(change.section) && 'Unknown list section in items')
    || (!isValidUUID(change.id) && 'items[].id must be a valid UUID')
    || (change.status === undefined && change.values === undefined
      && 'An item change needs status or values')
    || checkStatus(change);
  if (error) {
    return { error };
  }
  const out = { section: toSnake(change.section), id: change.id };
  if (change.status !== undefined) {
    out.status = change.status;
  }
  if (change.values !== undefined) {
    const { values, error: invalid } = snakeValues(change.values);
    if (invalid) {
      return { error: invalid };
    }
    out.values = values;
  }
  return { change: out };
}

function parseAdd(change) {
  const error = checkKeys(change, ['section', 'values', 'productLineId'], 'add change')
    || (!ITEM_SECTIONS.has(change.section) && 'Unknown list section in add')
    || ((change.section === 'productLineTopics') !== (change.productLineId !== undefined)
      && 'productLineId is required for productLineTopics, and only there')
    || (change.productLineId !== undefined && !isValidUUID(change.productLineId)
      && 'productLineId must be a valid UUID');
  if (error) {
    return { error };
  }
  const { values, error: invalid } = snakeValues(change.values);
  if (invalid) {
    return { error: invalid };
  }
  const out = { section: toSnake(change.section), values };
  if (change.productLineId !== undefined) {
    out.product_line_id = change.productLineId;
  }
  return { change: out };
}

function parseField(change) {
  const error = checkKeys(change, ['section', 'field', 'status', 'value'], 'field change')
    || (!FIELD_SECTIONS.has(change.section) && 'Unknown field section in fields')
    || ((typeof change.field !== 'string' || !CAMEL_NAME.test(change.field))
      && 'fields[].field must be a camelCase field name')
    || (RESERVED_KEYS.has(change.field) && `fields[].field must not be one of: ${[...RESERVED_KEYS].join(', ')}`)
    || (SECTIONS[change.section].exclude?.includes(toSnake(change.field))
      && `${change.section}.${change.field} is not editable here`)
    || (change.status === undefined && change.value === undefined
      && 'A field change needs status or value')
    || checkStatus(change);
  if (error) {
    return { error };
  }
  const out = { section: toSnake(change.section), field: toSnake(change.field) };
  if (change.status !== undefined) {
    out.status = change.status;
  }
  if (change.value !== undefined) {
    out.value = change.value;
  }
  return { change: out };
}

const PARSERS = { items: parseItem, add: parseAdd, fields: parseField };

const serializedSize = (value) => (value === undefined ? 0 : JSON.stringify(value).length);

/**
 * Validates a PATCH body and converts it to the wrpc_edit_brand_context input.
 * @returns {{ changes?: object, sections?: string[], error?: string }} sections are the API
 *   sections the changes touch.
 */
export function parseBrandContextChanges(body) {
  const error = checkKeys(body, Object.keys(PARSERS), 'body');
  if (error) {
    return { error: isPlainObject(body) ? error : 'Request body must be an object' };
  }
  const changes = {};
  const sections = new Set();
  let count = 0;
  let size = 0;
  for (const [key, parse] of Object.entries(PARSERS)) {
    if (body[key] !== undefined) {
      if (!Array.isArray(body[key])) {
        return { error: `${key} must be an array` };
      }
      if (count + body[key].length > MAX_BRAND_CONTEXT_CHANGES) {
        return { error: `Between 1 and ${MAX_BRAND_CONTEXT_CHANGES} changes are required` };
      }
      changes[key] = [];
      for (const raw of body[key]) {
        const { change, error: invalid } = parse(raw);
        if (invalid) {
          return { error: invalid };
        }
        const valueSize = serializedSize(change.values ?? change.value);
        if (valueSize > MAX_BRAND_CONTEXT_VALUE_SIZE) {
          return { error: `Each values or value may hold at most ${MAX_BRAND_CONTEXT_VALUE_SIZE} characters of JSON` };
        }
        size += valueSize;
        if (size > MAX_BRAND_CONTEXT_VALUES_TOTAL_SIZE) {
          return { error: `All values together may hold at most ${MAX_BRAND_CONTEXT_VALUES_TOTAL_SIZE} characters of JSON` };
        }
        changes[key].push(change);
        sections.add(READ_SECTION_OF[raw.section] || raw.section);
      }
      count += body[key].length;
    }
  }
  if (count === 0) {
    return { error: `Between 1 and ${MAX_BRAND_CONTEXT_CHANGES} changes are required` };
  }
  return { changes, sections: [...sections] };
}

const editError = (message, status, code, cause) => Object.assign(
  new ErrorWithStatusCode(message, status),
  { code, cause },
);

/**
 * Maps a wrpc_edit_brand_context error to the API error. The database error is kept as `cause`
 * for the caller's single log line; only the RPC's own 22023 messages reach the client.
 */
function mapEditError(error) {
  const code = error.code || '';
  if (code === '22023') {
    // The RPC's own messages: they name the section, field or item that was rejected.
    return editError(error.message, 400, BRAND_CONTEXT_EDIT_REJECTED_CODE, error);
  }
  if (code === '23505') {
    return editError('The change gives two brand context items the same name', 409, BRAND_CONTEXT_EDIT_CONFLICT_CODE, error);
  }
  if (/^2[23]/.test(code)) {
    return editError('A brand context value is not valid', 400, BRAND_CONTEXT_EDIT_REJECTED_CODE, error);
  }
  if (BUSY_SQLSTATES.has(code)) {
    return editError('The brand context is being updated; retry shortly', 503, BRAND_CONTEXT_EDIT_BUSY_CODE, error);
  }
  if (code === 'PGRST202') {
    return editError('Brand context editing is not available yet', 503, BRAND_CONTEXT_EDIT_UNAVAILABLE_CODE, error);
  }
  return new Error(`Failed to edit brand context: ${error.message}`, { cause: error });
}

/**
 * Applies customer edits and reviews through wrpc_edit_brand_context, all or nothing.
 * @returns {Promise<{items: object[], fields: object[]}>} the changed rows, camelCase.
 */
export async function editBrandContext({
  organizationId, brandId, changes, updatedBy, postgrestClient,
}) {
  if (!postgrestClient?.rpc) {
    throw new Error('PostgREST client is required');
  }
  const { data, error } = await postgrestClient.rpc('wrpc_edit_brand_context', {
    p_organization_id: organizationId,
    p_brand_id: brandId,
    p_changes: changes,
    p_updated_by: updatedBy,
  });
  if (error) {
    throw mapEditError(error);
  }
  return {
    items: asArray(data?.items).map((item) => ({
      section: toCamel(item.section), id: item.id, currentId: item.current_id,
    })),
    fields: asArray(data?.fields).map((item) => ({
      section: toCamel(item.section), field: toCamel(item.field),
    })),
  };
}
