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

import { normalizeCompetitorUrl } from '../competitor-url.js';
import { dedupeAliases } from './aliases.js';
import { normalizeBenchmarkDomain, siteIdentityFor } from './brand-urls.js';

/**
 * @typedef {{id: string, organizationId: string, workspaceId: string, name: string,
 * aliases: string[], urls: string[]}} PreviewBrand
 * @typedef {{id: string, name: string, url: string|null, aliases: string[],
 * source: string, status: string}} StoredCompetitor
 * @typedef {{id: string, brand_name: string, brand_aliases?: string[],
 * primary_url?: string|null, domain?: string|null, root_domain?: string|null,
 * main_brand?: boolean}} PreviewBenchmark
 * @typedef {{projectId: string, benchmarks: PreviewBenchmark[]}} ProjectSnapshot
 * @typedef {{projectId: string, benchmarkId: string, name: string, url: string}} Evidence
 * @typedef {{code: string, message: string, evidence: Evidence[],
 * competitorIds?: string[]}} Conflict
 * @typedef {{name: string, url: string, aliases: string[], evidence: Evidence[]}} Candidate
 */

const key = (value) => value.trim().toLowerCase();
const compare = (a, b) => (a < b ? -1 : Number(a > b));
const sortedAliases = (values) => dedupeAliases(values).sort(compare);
const namesOf = (row) => new Set([row.name, ...row.aliases].map(key));
const overlaps = (a, b) => [...a].some((name) => b.has(name));
const missingAliases = (before, after) => {
  const existing = new Set(before.map(key));
  return sortedAliases(after).filter((alias) => !existing.has(key(alias)));
};

/**
 * A pure, read-only proposal: existing identity, URL, source and lifecycle never change.
 * Ambiguity blocks completion; a host alone must not collapse sibling brands.
 *
 * @param {PreviewBrand} brand
 * @param {StoredCompetitor[]} competitors
 * @param {ProjectSnapshot[]} projects
 */
export function planCompetitorImport(brand, competitors, projects) {
  /** @type {Conflict[]} */
  const conflicts = [];
  /** @type {Candidate[]} */
  const selfBrandExclusions = [];
  /** @type {Evidence[]} */
  const mainBrandExclusions = [];
  /** @type {Map<string, Candidate>} */
  const groups = new Map();
  const ownNames = namesOf(brand);
  const ownHosts = new Set(brand.urls.flatMap((url) => {
    try {
      return [normalizeBenchmarkDomain(normalizeCompetitorUrl(url, brand.name))];
    } catch {
      conflicts.push({
        code: 'invalid_brand_url', message: 'Brand has an invalid URL', evidence: [],
      });
      return [];
    }
  }).filter(Boolean));
  if (ownHosts.size === 0) {
    conflicts.push({
      code: 'missing_brand_url', message: 'Cannot identify the brand host safely', evidence: [],
    });
  }
  const rows = [...competitors].sort((a, b) => compare(a.id, b.id));
  /** @type {Set<string>} */
  const invalidCompetitorIds = new Set();
  for (const row of rows) {
    try {
      normalizeCompetitorUrl(row.url, row.name);
    } catch {
      invalidCompetitorIds.add(row.id);
      conflicts.push({
        code: 'invalid_stored_url',
        message: `Stored competitor ${row.id} has no valid URL`,
        competitorIds: [row.id],
        evidence: [],
      });
    }
  }
  const projectEvidence = [...projects].sort((a, b) => compare(a.projectId, b.projectId));
  for (const project of projectEvidence) {
    const benchmarks = [...project.benchmarks].sort((a, b) => compare(a.id, b.id));
    benchmarks.forEach((benchmark) => {
      const raw = benchmark.primary_url ?? benchmark.domain ?? benchmark.root_domain;
      let url;
      try {
        // Bare domains are the vendor's normal URL representation; keep any tracked path.
        url = normalizeCompetitorUrl(
          typeof raw === 'string' && !raw.includes('://') ? `https://${raw}` : raw,
          benchmark.brand_name,
        );
      } catch {
        conflicts.push({
          code: 'invalid_benchmark_url',
          message: `Benchmark ${benchmark.id} has no valid URL`,
          evidence: [{
            projectId: project.projectId,
            benchmarkId: benchmark.id,
            name: benchmark.brand_name,
            url: '',
          }],
        });
        return;
      }
      const evidence = {
        projectId: project.projectId,
        benchmarkId: benchmark.id,
        name: benchmark.brand_name,
        url,
      };
      if (benchmark.main_brand === true) {
        mainBrandExclusions.push(evidence);
        return;
      }
      const candidate = {
        name: benchmark.brand_name.trim(),
        url,
        aliases: sortedAliases(benchmark.brand_aliases ?? []),
        evidence: [evidence],
      };
      const host = normalizeBenchmarkDomain(url);
      if (ownHosts.has(host) && overlaps(ownNames, namesOf(candidate))) {
        selfBrandExclusions.push(candidate);
        return;
      }
      const groupKey = JSON.stringify([host, key(candidate.name)]);
      const previous = groups.get(groupKey);
      if (previous) {
        previous.aliases = sortedAliases([...previous.aliases, ...candidate.aliases]);
        previous.evidence.push(evidence);
      } else {
        groups.set(groupKey, candidate);
      }
    });
  }

  const candidates = [...groups.values()].sort((a, b) => (
    compare(key(a.name), key(b.name)) || compare(a.url, b.url)
  ));
  /** @type {(Candidate & {source: string, status: string})[]} */
  const inserts = [];
  /** @type {Map<string, {competitorId: string, name: string, url: string|null,
   * source: string, status: string, aliasesBefore: string[], addedAliases: string[],
   * aliasesAfter: string[], evidence: Evidence[]}>} */
  const mergesById = new Map();
  candidates.forEach((candidate) => {
    const host = normalizeBenchmarkDomain(candidate.url);
    const hostMatches = rows.filter((row) => normalizeBenchmarkDomain(row.url) === host);
    const nameMatches = rows.filter((row) => overlaps(namesOf(row), namesOf(candidate)));
    const identities = new Set(candidate.evidence.map((item) => siteIdentityFor(item.url)));
    if (identities.size > 1) {
      conflicts.push({
        code: hostMatches.length > 0 || nameMatches.length > 0
          ? 'ambiguous_identity' : 'ambiguous_new_identity',
        message: 'Observed competitor has conflicting tracked URLs',
        evidence: candidate.evidence,
      });
      return;
    }
    const namedHostMatches = hostMatches.filter((row) => nameMatches.includes(row));
    const sameHostCandidates = candidates.filter((other) => (
      normalizeBenchmarkDomain(other.url) === host
    ));
    let matches;
    if (hostMatches.length === 1 && sameHostCandidates.length === 1) {
      if (namedHostMatches.length === 0
        && siteIdentityFor(hostMatches[0].url) !== siteIdentityFor(candidate.url)) {
        conflicts.push({
          code: 'ambiguous_host',
          message: 'Host matches but names/aliases and tracked paths identify different brands',
          evidence: candidate.evidence,
          competitorIds: [hostMatches[0].id],
        });
        return;
      }
      matches = hostMatches;
    } else if (hostMatches.length > 0) {
      matches = namedHostMatches;
      if (matches.length === 0) {
        conflicts.push({
          code: 'ambiguous_host',
          message: 'Shared host has no unambiguous name/alias match',
          evidence: candidate.evidence,
          competitorIds: hostMatches.map((row) => row.id),
        });
        return;
      }
    } else {
      matches = nameMatches;
    }
    if (matches.length > 1 || nameMatches.some((row) => !matches.includes(row))) {
      conflicts.push({
        code: 'ambiguous_identity',
        message: 'Host and name/alias evidence do not resolve one row',
        evidence: candidate.evidence,
        competitorIds: [...new Set([...matches, ...nameMatches]
          .map((row) => row.id))].sort(compare),
      });
      return;
    }
    const existing = matches[0];
    if (existing && existing.status !== 'active') {
      conflicts.push({
        code: 'protected_lifecycle',
        message: `Existing competitor is ${existing.status}`,
        evidence: candidate.evidence,
        competitorIds: [existing.id],
      });
      return;
    }
    if (existing) {
      if (invalidCompetitorIds.has(existing.id)) {
        return;
      }
      const prior = mergesById.get(existing.id);
      const addedAliases = missingAliases([existing.name, ...existing.aliases], [
        ...(prior?.addedAliases ?? []), ...candidate.aliases,
      ]);
      mergesById.set(existing.id, {
        competitorId: existing.id,
        name: existing.name,
        url: existing.url,
        source: existing.source,
        status: existing.status,
        aliasesBefore: [...existing.aliases],
        addedAliases,
        aliasesAfter: [...existing.aliases, ...addedAliases],
        evidence: [...(prior?.evidence ?? []), ...candidate.evidence],
      });
      return;
    }
    const otherNames = candidates.filter((other) => (
      other !== candidate && overlaps(namesOf(other), namesOf(candidate))
    ));
    if (otherNames.length > 0) {
      conflicts.push({
        code: 'ambiguous_new_identity',
        message: 'New competitor has conflicting names, aliases or URLs',
        evidence: candidate.evidence,
      });
      return;
    }
    inserts.push({ ...candidate, source: 'ai_generated', status: 'active' });
  });
  const addedBrandAliases = missingAliases(
    [brand.name, ...brand.aliases], (
      selfBrandExclusions.flatMap((row) => [row.name, ...row.aliases])
    ),
  );
  const aliasMerges = [...mergesById.values()].filter((merge) => merge.addedAliases.length > 0);
  /** @type {Map<string, Set<string>>} */
  const owners = new Map();
  const claim = (owner, aliases) => {
    for (const alias of aliases) {
      const normalized = key(alias);
      if (!owners.has(normalized)) {
        owners.set(normalized, new Set());
      }
      owners.get(normalized)?.add(owner);
    }
  };
  claim(`brand:${brand.id}`, [brand.name, ...brand.aliases]);
  rows.forEach((row) => claim(`competitor:${row.id}`, [row.name, ...row.aliases]));
  const additions = [
    ...inserts.map((row) => ({
      owner: `insert:${row.name}:${row.url}`,
      aliases: [row.name, ...row.aliases],
      evidence: row.evidence,
    })),
    ...aliasMerges.map((row) => ({
      owner: `competitor:${row.competitorId}`,
      aliases: row.addedAliases,
      evidence: row.evidence,
    })),
    {
      owner: `brand:${brand.id}`,
      aliases: addedBrandAliases,
      evidence: selfBrandExclusions.flatMap((row) => row.evidence),
    },
  ];
  additions.forEach((addition) => claim(addition.owner, addition.aliases));
  const reported = new Set();
  for (const addition of additions) {
    for (const alias of addition.aliases) {
      const normalized = key(alias);
      if ((owners.get(normalized)?.size ?? 0) > 1 && !reported.has(normalized)) {
        reported.add(normalized);
        conflicts.push({
          code: 'alias_ownership',
          message: `Proposed name/alias "${alias}" is claimed by more than one identity`,
          evidence: additions
            .filter((other) => other.aliases.some((name) => key(name) === normalized))
            .flatMap((other) => other.evidence),
        });
      }
    }
  }
  return {
    schemaVersion: 1,
    mode: 'dry-run',
    complete: conflicts.length === 0,
    organizationId: brand.organizationId,
    brandId: brand.id,
    workspaceId: brand.workspaceId,
    projects: projectEvidence.map((project) => ({
      projectId: project.projectId, benchmarkCount: project.benchmarks.length, view: 'published',
    })),
    inserts,
    aliasMerges,
    brandAliases: {
      before: [...brand.aliases],
      added: addedBrandAliases,
      after: [...brand.aliases, ...addedBrandAliases],
    },
    selfBrandExclusions,
    mainBrandExclusions,
    conflicts,
  };
}
