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

/* eslint-disable max-len -- test fixtures and assertion messages are clearer on one line */

import { expect } from 'chai';
import {
  isSelectableProject, listSelectableProjects, resolveProject,
} from '../../../src/support/seo/project-scope.js';
import { SeoError } from '../../../src/support/seo/errors.js';

const project = (id, overrides = {}) => ({
  id,
  title: id,
  domain: 'example-bank.com',
  publishStatus: 'live',
  keywordsCount: 10,
  targetsCount: 1,
  isFavorite: false,
  ...overrides,
});

describe('seo project-scope', () => {
  describe('isSelectableProject', () => {
    it('accepts live projects and projects with unpublished updates that have data', () => {
      expect(isSelectableProject(project('a'))).to.equal(true);
      expect(isSelectableProject(project('a', { publishStatus: 'live_with_unpublished_updates' }))).to.equal(true);
    });

    it('rejects empty and unpublished projects', () => {
      expect(isSelectableProject(project('a', { keywordsCount: 0 }))).to.equal(false);
      expect(isSelectableProject(project('a', { targetsCount: 0 }))).to.equal(false);
      expect(isSelectableProject(project('a', { publishStatus: 'unpublished' }))).to.equal(false);
      expect(isSelectableProject(project('a', { publishStatus: null }))).to.equal(false);
    });
  });

  describe('listSelectableProjects', () => {
    const projects = [
      project('fav', { domain: 'competitor-a.com', isFavorite: true }),
      project('empty', { keywordsCount: 0 }),
      project('own', { domain: 'www.Example-Bank.com' }),
    ];
    const hosts = new Set(['example-bank.com']);

    it('keeps the upstream order exactly, skipping empty projects', () => {
      expect(listSelectableProjects(projects, hosts).map((p) => p.id)).to.deep.equal(['fav', 'own']);
    });

    it('flags matchesBrand against the brand hosts, normalising the project domain', () => {
      expect(listSelectableProjects(projects, hosts).map((p) => p.matchesBrand))
        .to.deep.equal([false, true]);
    });

    it('marks the FIRST selectable project (the upstream default) and only it as default', () => {
      expect(listSelectableProjects(projects, hosts).map((p) => p.isDefault))
        .to.deep.equal([true, false]);
    });

    it('does not re-sort: a favourite that is not the brand project stays first', () => {
      const [first] = listSelectableProjects(projects, hosts);
      expect(first.id).to.equal('fav');
      expect(first.matchesBrand).to.equal(false);
      expect(first.isFavorite).to.equal(true);
    });

    describe('limitToBrand (a workspace shared with other brands)', () => {
      const shared = [
        project('fav', { domain: 'competitor-a.com', isFavorite: true }),
        project('empty', { domain: 'example-bank.com', keywordsCount: 0 }),
        project('own', { domain: 'www.Example-Bank.com' }),
        project('other', { domain: 'example-bank.com.evil.test' }),
        project('own-two', { domain: 'https://example-bank.com/' }),
      ];

      it('keeps only the non-empty projects whose domain is one of the brand hosts (www stripped, lowercase)', () => {
        expect(listSelectableProjects(shared, hosts, { limitToBrand: true }).map((p) => p.id)).to.deep.equal(['own', 'own-two']);
        expect(listSelectableProjects(shared, hosts, { limitToBrand: true }).every((p) => p.matchesBrand)).to.equal(true);
      });

      it('does not limit when the workspace is the brand\'s own (the default)', () => {
        expect(listSelectableProjects(shared, hosts).map((p) => p.id)).to.deep.equal(['fav', 'own', 'other', 'own-two']);
        expect(listSelectableProjects(shared, hosts, { limitToBrand: false }).map((p) => p.id)).to.deep.equal(['fav', 'own', 'other', 'own-two']);
      });

      it('applies the default rule to the narrowed set: the first brand project is the default, not the favourite', () => {
        expect(listSelectableProjects(shared, hosts, { limitToBrand: true }).map((p) => p.isDefault)).to.deep.equal([true, false]);
      });

      it('is empty when no project matches the brand', () => {
        expect(listSelectableProjects(shared, new Set(['nobody.test']), { limitToBrand: true })).to.deep.equal([]);
      });
    });

    it('returns nothing for a workspace with no data', () => {
      expect(listSelectableProjects([project('x', { keywordsCount: 0 })], hosts)).to.deep.equal([]);
    });
  });

  describe('resolveProject', () => {
    const selectable = listSelectableProjects(
      [project('11111111-1111-4111-8111-111111111111'), project('22222222-2222-4222-8222-222222222222')],
      new Set(),
    );

    it('defaults to the first selectable project when none is requested', () => {
      const { project: resolved, defaulted } = resolveProject(selectable, null);
      expect(resolved.id).to.equal('11111111-1111-4111-8111-111111111111');
      expect(defaulted).to.equal(true);
    });

    it('finds a requested project case-insensitively and reports it as not defaulted', () => {
      const { project: resolved, defaulted } = resolveProject(selectable, '22222222-2222-4222-8222-222222222222'.toUpperCase());
      expect(resolved.id).to.equal('22222222-2222-4222-8222-222222222222');
      expect(defaulted).to.equal(false);
    });

    it('answers 404 projectNotAllowed for a project that is not selectable in the workspace (a 403 would make the MCP transport evict valid sessions)', () => {
      expect(() => resolveProject(selectable, '33333333-3333-4333-8333-333333333333'))
        .to.throw(SeoError).with.property('code', 'projectNotAllowed');
      expect(() => resolveProject(selectable, '33333333-3333-4333-8333-333333333333'))
        .to.throw(SeoError).with.property('status', 404);
    });

    it('answers 404 seoNotAvailable, even for a named project, when nothing is selectable at all', () => {
      expect(() => resolveProject([], '33333333-3333-4333-8333-333333333333')).to.throw(SeoError).with.property('code', 'seoNotAvailable');
    });

    it('answers 404 seoNotAvailable when there is nothing to default to', () => {
      expect(() => resolveProject([], null)).to.throw(SeoError).with.property('code', 'seoNotAvailable');
      expect(() => resolveProject([], null)).to.throw(SeoError).with.property('status', 404);
    });
  });
});
