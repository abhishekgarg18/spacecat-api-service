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

import crypto from 'crypto';
import { badRequest, createResponse } from '@adobe-aem-sites/spacecat-shared-http-utils';
import {
  appendSheetRow,
  sharepointPathFor,
  publishPathFor,
} from './llmo-sheet-write.js';
import { notifyPersonaRequest } from '../../support/persona-request-alert.js';

// Customer-defined personas live in their own tab of the site's Strategic
// Recommendations workbook. Generated personas stay in `shared-Synthetic Personas`.
// The DRS publisher keeps tabs it does not own only when its workbook download succeeds;
// on a failed download it uploads a fresh workbook without this tab, so every stored row
// is logged to allow rebuilding it.
export const PERSONAS_SHEET_TYPE = 'strategic-recommendations';
export const PERSONAS_DATA_SOURCE = 'strategic_recommendations_template';
export const PERSONAS_SHEET = 'shared-Personas';
export const PERSONAS_COLUMNS = ['id', 'persona', 'description', 'created_at', 'deleted', 'source'];

export const PERSONA_MAX_LENGTH = 100;
// Deletes name generated personas, which DRS does not cap (6-14 words plus a region suffix).
export const PERSONA_DELETE_MAX_LENGTH = 500;
export const DESCRIPTION_MAX_LENGTH = 1000;

const REQUEST_FIELDS = new Set(['persona', 'description', 'deleted']);

// Letters, marks, digits, spaces and common name punctuation, checked after whitespace is
// collapsed: names end up inside LLM prompts, so control/invisible characters, quotes, braces
// and backticks are refused. Keep in sync with `CustomPersonaAdd.persona.pattern` in
// docs/openapi/schemas.yaml.
export const PERSONA_NAME_PATTERN = /^[\p{L}\p{M}\p{N} &+/'’(),.:?!%#–—-]+$/u;
const LINE_BREAK_OR_TAB = /[\t\n\v\f\r\u2028\u2029]/;

const collapse = (value) => value.trim().replace(/\s+/g, ' ');
const normalizeName = (value) => collapse(value).toLowerCase();

/**
 * Adds or deletes a persona in the site's Personas tab and notifies the
 * persona-requests Slack channel, since both change which prompts get generated.
 *
 * With `deleted: true`, a live customer-added persona of that name is soft-deleted in
 * place; otherwise the name is a generated persona (derived from the Synthetic Personas
 * sheet, which DRS owns) and a deleted `source: generated` row records the hide.
 * That only hides the card: generated names change between runs, so nothing stops a
 * similar persona from being generated again.
 *
 * Name rules (single line, length, PERSONA_NAME_PATTERN, whitespace collapsed) apply to
 * adds. Deletes name personas the customer did not write, so they only get a looser length
 * cap and are stored trimmed but otherwise as sent: the UI hides a generated persona by an
 * exact (case-insensitive) match on its name.
 *
 * @param {object} context - Request context (data, env, log).
 * @param {object} site - The access-checked site.
 * @param {object} llmoConfig - The site's LLMO config (provides dataFolder).
 * @returns {Promise<Response>} 201 with the added row, or 200 with the deleted row.
 */
export async function handleAddCustomPersona(context, site, llmoConfig) {
  const { data, env, log } = context;
  if (data === null || typeof data !== 'object' || Array.isArray(data)
    || !Object.keys(data).every((k) => REQUEST_FIELDS.has(k))) {
    return badRequest('Request body must be an object with only persona, description and deleted');
  }
  const { persona, description = '', deleted = false } = data;
  if (typeof persona !== 'string' || !persona.trim()) {
    return badRequest('persona must be a non-empty string');
  }
  if (typeof description !== 'string') {
    return badRequest('description must be a string');
  }
  if (typeof deleted !== 'boolean') {
    return badRequest('deleted must be a boolean');
  }
  const name = deleted ? persona.trim() : collapse(persona);
  const desc = description.trim();
  const maxLength = deleted ? PERSONA_DELETE_MAX_LENGTH : PERSONA_MAX_LENGTH;
  if (name.length > maxLength) {
    return badRequest(`persona must be at most ${maxLength} characters`);
  }
  if (!deleted && LINE_BREAK_OR_TAB.test(persona.trim())) {
    return badRequest('persona must be a single line');
  }
  if (!deleted && !PERSONA_NAME_PATTERN.test(name)) {
    return badRequest('persona may only contain letters, digits, spaces and basic punctuation');
  }
  if (desc.length > DESCRIPTION_MAX_LENGTH) {
    return badRequest(`description must be at most ${DESCRIPTION_MAX_LENGTH} characters`);
  }

  const now = new Date().toISOString();
  const key = normalizeName(name);
  const isLive = (r) => !r.deleted && normalizeName(r.persona) === key;
  const values = deleted
    ? {
      id: crypto.randomUUID(), persona: name, description: '', created_at: now, deleted: now, source: 'generated',
    }
    : {
      id: crypto.randomUUID(), persona: name, description: desc, created_at: now, deleted: '', source: 'custom',
    };

  const { dataFolder } = llmoConfig;
  let stored;
  try {
    ({ row: stored } = await appendSheetRow({
      sharepointPath: sharepointPathFor(dataFolder, PERSONAS_SHEET_TYPE, PERSONAS_DATA_SOURCE),
      publishPath: publishPathFor(dataFolder, PERSONAS_SHEET_TYPE, PERSONAS_DATA_SOURCE),
      sheet: PERSONAS_SHEET,
      columns: PERSONAS_COLUMNS,
      values,
      ...(deleted
        ? { updateWith: (r) => (isLive(r) ? { deleted: now } : null) }
        : { rejectIf: (rows) => (rows.some(isLive) ? `A persona named "${name}" already exists` : null) }),
    }, { env, log }));
  } catch (error) {
    if (error.statusCode === 404) {
      return createResponse({ message: 'Strategic recommendations are not available for this site yet' }, 404);
    }
    if (error.statusCode === 409) {
      return createResponse({ message: error.message }, 409);
    }
    throw error;
  }
  log.info(`[custom-personas] ${deleted ? 'deleted' : 'added'} persona row for site ${site.getId()}: ${JSON.stringify(stored)}`);

  await notifyPersonaRequest({
    action: deleted ? 'deleted' : 'added',
    source: stored.source || 'custom',
    baseURL: site.getBaseURL(),
    siteId: site.getId(),
    persona: stored.persona,
    description: stored.description,
  }, env, log);

  return createResponse(stored, deleted ? 200 : 201);
}
