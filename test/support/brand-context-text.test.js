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

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';

import {
  getBrandContextText,
  mapBrandContextText,
  markBrandContextSuggestionReviewed,
  parseBrandContextTextInput,
  saveBrandContextText,
  validateSuggestionFingerprint,
} from '../../src/support/brand-context-text.js';

use(chaiAsPromised);

const ORG = '0663cae1-b56f-43ba-8a4a-0ba1a0fccd1c';
const BRAND = '019ce709-c2c4-732c-8cd2-26ce75969809';
const TEMPLATE = {
  template_status: 'generated',
  input_fingerprint: 'fp-2',
  text: 'Acme makes sofas.',
  generated_at: '2026-11-10T00:00:00Z',
  approved_text: 'Acme sells furniture.',
  approved_at: '2026-11-01T00:00:00.123456+00:00',
  approved_by: 'a@example.com',
  approved_source: 'customer',
  reviewed_fingerprint: 'fp-1',
  reviewed_at: '2026-11-01T00:00:00Z',
};

describe('brand-context-text', () => {
  describe('validateSuggestionFingerprint', () => {
    it('accepts 1-200 characters and rejects anything else', () => {
      expect(validateSuggestionFingerprint('fp')).to.equal(null);
      expect(validateSuggestionFingerprint('x'.repeat(200))).to.equal(null);
      expect(validateSuggestionFingerprint(undefined)).to.equal('fingerprint is required');
      expect(validateSuggestionFingerprint('  ')).to.equal('fingerprint is required');
      expect(validateSuggestionFingerprint(42)).to.equal('fingerprint is required');
      expect(validateSuggestionFingerprint('x'.repeat(201))).to.match(/at most 200/);
    });
  });

  describe('parseBrandContextTextInput', () => {
    it('sanitizes and trims the text, and clears it when blank or null', () => {
      expect(parseBrandContextTextInput({
        text: ' Acme\u200B sells sofas. ', expectedApprovedAt: TEMPLATE.approved_at, fingerprint: 'fp-2',
      })).to.deep.equal({
        input: {
          text: 'Acme sells sofas.', expectedApprovedAt: TEMPLATE.approved_at, fingerprint: 'fp-2', source: 'customer',
        },
      });
      expect(parseBrandContextTextInput({ text: '  ', expectedApprovedAt: null }).input)
        .to.deep.equal({
          text: null, expectedApprovedAt: null, fingerprint: null, source: 'customer',
        });
      expect(parseBrandContextTextInput({
        text: null, expectedApprovedAt: '2026-11-01T00:00:00Z', fingerprint: null,
      }).input).to.deep.equal({
        text: null, expectedApprovedAt: '2026-11-01T00:00:00Z', fingerprint: null, source: 'customer',
      });
      expect(parseBrandContextTextInput({ text: '😀'.repeat(4000), expectedApprovedAt: null }).error)
        .to.equal(undefined);
    });

    it('accepts source ai_generated with a fingerprint and text', () => {
      expect(parseBrandContextTextInput({
        text: ' Acme sells sofas. ', expectedApprovedAt: null, fingerprint: 'fp-2', source: 'ai_generated',
      })).to.deep.equal({
        input: {
          text: 'Acme sells sofas.', expectedApprovedAt: null, fingerprint: 'fp-2', source: 'ai_generated',
        },
      });
      expect(parseBrandContextTextInput({
        text: 'x', expectedApprovedAt: null, source: 'customer',
      }).input.source).to.equal('customer');
    });

    [
      [null, 'Request body must be an object'],
      [[], 'Request body must be an object'],
      [{ expectedApprovedAt: null }, 'text must be a string or null'],
      [{ text: 3, expectedApprovedAt: null }, 'text must be a string or null'],
      [{ text: 'x'.repeat(4001), expectedApprovedAt: null }, 'text must be at most 4000 characters'],
      [{ text: 'x' }, 'expectedApprovedAt is required (null when there was no approved text)'],
      [{ text: 'x', expectedApprovedAt: 42 }, 'expectedApprovedAt must be an ISO 8601 timestamp or null'],
      [{ text: 'x', expectedApprovedAt: 'yesterday' }, 'expectedApprovedAt must be an ISO 8601 timestamp or null'],
      [{ text: 'x', expectedApprovedAt: '2026-13-45T00:00:00Z' }, 'expectedApprovedAt must be an ISO 8601 timestamp or null'],
      [{ text: 'x', expectedApprovedAt: null, fingerprint: ' ' }, 'fingerprint is required'],
      [{ text: 'x', expectedApprovedAt: null, source: 'robot' }, 'source must be customer or ai_generated'],
      [{ text: 'x', expectedApprovedAt: null, source: null }, 'source must be customer or ai_generated'],
      [{ text: 'x', expectedApprovedAt: null, source: 'ai_generated' }, 'source ai_generated requires a valid fingerprint: fingerprint is required'],
      [{
        text: 'x', expectedApprovedAt: null, fingerprint: null, source: 'ai_generated',
      }, 'source ai_generated requires a valid fingerprint: fingerprint is required'],
      [{
        text: ' \u200B ', expectedApprovedAt: null, fingerprint: 'fp-2', source: 'ai_generated',
      }, 'source ai_generated requires non-empty text'],
      [{
        text: null, expectedApprovedAt: null, fingerprint: 'fp-2', source: 'ai_generated',
      }, 'source ai_generated requires non-empty text'],
    ].forEach(([body, message]) => {
      it(`rejects ${JSON.stringify(body).slice(0, 80)}`, () => {
        expect(parseBrandContextTextInput(body)).to.deep.equal({ error: message });
      });
    });
  });

  describe('mapBrandContextText', () => {
    it('shows a generated suggestion the customer has not reviewed', () => {
      expect(mapBrandContextText(TEMPLATE)).to.deep.equal({
        approved: {
          text: 'Acme sells furniture.',
          approvedAt: '2026-11-01T00:00:00.123456+00:00',
          approvedBy: 'a@example.com',
          source: 'customer',
        },
        suggestion: { text: 'Acme makes sofas.', fingerprint: 'fp-2', generatedAt: '2026-11-10T00:00:00Z' },
        showSuggestion: true,
        reviewedFingerprint: 'fp-1',
        reviewedAt: '2026-11-01T00:00:00Z',
      });
      const noApproved = {
        ...TEMPLATE,
        approved_text: null,
        approved_at: null,
        approved_by: null,
        generated_at: undefined,
      };
      expect(mapBrandContextText(noApproved)).to.include({ showSuggestion: true });
      expect(mapBrandContextText(noApproved).suggestion.generatedAt).to.equal(null);
    });

    it('hides a reviewed, equal or not generated suggestion', () => {
      const hidden = [
        { ...TEMPLATE, reviewed_fingerprint: 'fp-2' },
        { ...TEMPLATE, approved_text: '  Acme makes sofas.\n' },
        { ...TEMPLATE, template_status: 'insufficient_grounding' },
      ];
      for (const row of hidden) {
        expect(mapBrandContextText(row).showSuggestion, JSON.stringify(row)).to.equal(false);
      }
    });

    it('has no suggestion without text or fingerprint', () => {
      for (const row of [{ ...TEMPLATE, text: '  ' }, { ...TEMPLATE, input_fingerprint: null }]) {
        expect(mapBrandContextText(row)).to.include({ suggestion: null, showSuggestion: false });
      }
    });

    it('returns the approved text alone for a row saved before any run', () => {
      expect(mapBrandContextText({ approved_text: 'Mine', approved_at: 't', approved_by: 'u' }))
        .to.deep.equal({
          approved: {
            text: 'Mine', approvedAt: 't', approvedBy: 'u', source: null,
          },
          suggestion: null,
          showSuggestion: false,
          reviewedFingerprint: null,
          reviewedAt: null,
        });
    });

    it('maps the approved source from the row only when there is approved text', () => {
      expect(mapBrandContextText({ ...TEMPLATE, approved_source: 'ai_generated' }).approved.source)
        .to.equal('ai_generated');
      expect(mapBrandContextText({ ...TEMPLATE, approved_text: null, approved_source: 'ai_generated' }).approved.source)
        .to.equal(null);
    });

    it('returns nulls when there is no template row', () => {
      expect(mapBrandContextText(null)).to.deep.equal({
        approved: {
          text: null, approvedAt: null, approvedBy: null, source: null,
        },
        suggestion: null,
        showSuggestion: false,
        reviewedFingerprint: null,
        reviewedAt: null,
      });
    });
  });

  describe('getBrandContextText', () => {
    const clientWith = (result) => {
      const query = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves(result),
      };
      return { from: sinon.stub().returns(query), query };
    };

    it('reads the brand with its template row', async () => {
      const client = clientWith({ data: { id: BRAND, status: 'active', template: [TEMPLATE] }, error: null });

      expect((await getBrandContextText(ORG, BRAND, client)).showSuggestion).to.equal(true);
      expect(client.from).to.have.been.calledWith('brands');
      expect(client.query.select.firstCall.args[0]).to.match(/^id,status,template:brand_context_generated_template\(.*approved_text,approved_at,approved_by,approved_source,reviewed_fingerprint,reviewed_at\)$/);
      expect(client.query.eq).to.have.been.calledWith('organization_id', ORG);
      expect(client.query.eq).to.have.been.calledWith('id', BRAND);

      const single = clientWith({ data: { id: BRAND, status: 'active', template: TEMPLATE }, error: null });
      expect((await getBrandContextText(ORG, BRAND, single)).approved.text).to.equal('Acme sells furniture.');
      const none = clientWith({ data: { id: BRAND, status: 'active', template: [] }, error: null });
      expect((await getBrandContextText(ORG, BRAND, none)).approved.text).to.equal(null);
    });

    it('returns null for an unknown or deleted brand', async () => {
      const client = clientWith({ data: null, error: null });
      expect(await getBrandContextText(ORG, BRAND, client)).to.equal(null);
      expect(await getBrandContextText(ORG, BRAND, clientWith({ data: { id: BRAND, status: 'deleted' }, error: null }))).to.equal(null);
    });

    it('throws when the client is missing or the read fails', async () => {
      await expect(getBrandContextText(ORG, BRAND, null)).to.be.rejectedWith('PostgREST client is required');
      await expect(getBrandContextText(ORG, BRAND, clientWith({ data: null, error: { message: 'boom' } })))
        .to.be.rejectedWith('Failed to read brand context text: boom');
    });
  });

  describe('saveBrandContextText', () => {
    const args = (rpc) => ({
      organizationId: ORG,
      brandId: BRAND,
      text: 'Mine',
      expectedApprovedAt: null,
      fingerprint: 'fp-2',
      source: 'ai_generated',
      updatedBy: 'a@example.com',
      postgrestClient: { rpc },
    });

    it('calls the RPC and returns its outcome', async () => {
      const rpc = sinon.stub().resolves({
        data: [{ outcome: 'saved', approved_at: 't', approved_source: 'ai_generated' }], error: null,
      });

      expect(await saveBrandContextText(args(rpc))).to.deep.equal({
        outcome: 'saved', approvedAt: 't', approvedSource: 'ai_generated',
      });
      expect(rpc).to.have.been.calledOnceWith('wrpc_save_brand_context_text', {
        p_organization_id: ORG,
        p_brand_id: BRAND,
        p_text: 'Mine',
        p_expected_approved_at: null,
        p_fingerprint: 'fp-2',
        p_updated_by: 'a@example.com',
        p_source: 'ai_generated',
      });

      rpc.resolves({ data: { outcome: 'conflict' }, error: null });
      expect(await saveBrandContextText(args(rpc)))
        .to.deep.equal({ outcome: 'conflict', approvedAt: null, approvedSource: null });
      rpc.resolves({ data: null, error: null });
      expect(await saveBrandContextText(args(rpc)))
        .to.deep.equal({ outcome: null, approvedAt: null, approvedSource: null });
    });

    it('throws a 400 for an RPC input rejection and an error otherwise', async () => {
      await expect(saveBrandContextText({ ...args(null), postgrestClient: {} }))
        .to.be.rejectedWith('PostgREST client is required');
      const rpc = sinon.stub().resolves({ data: null, error: { code: '22023', message: 'text too long' } });
      await expect(saveBrandContextText(args(rpc))).to.be.rejected.and.eventually.include({
        message: 'text too long', status: 400,
      });
      rpc.resolves({ data: null, error: { code: '22008', message: 'date/time field value out of range' } });
      await expect(saveBrandContextText(args(rpc))).to.be.rejected.and.eventually.include({
        message: 'date/time field value out of range', status: 400,
      });
      rpc.resolves({ data: null, error: { code: 'XX000', message: 'boom' } });
      const error = await saveBrandContextText(args(rpc)).catch((e) => e);
      expect(error.message).to.equal('Failed to save brand context text: boom');
      expect(error.status).to.equal(undefined);
    });
  });

  describe('markBrandContextSuggestionReviewed', () => {
    const args = (rpc) => ({
      organizationId: ORG, brandId: BRAND, fingerprint: 'fp-2', postgrestClient: { rpc },
    });

    it('calls the RPC and returns whether the brand matched', async () => {
      const rpc = sinon.stub().resolves({ data: [{ matched: true, changed: true, reviewed_at: 't' }], error: null });

      expect(await markBrandContextSuggestionReviewed(args(rpc)))
        .to.deep.equal({ matched: true, changed: true });
      expect(rpc).to.have.been.calledOnceWith('wrpc_set_brand_context_suggestion_reviewed', {
        p_organization_id: ORG, p_brand_id: BRAND, p_fingerprint: 'fp-2',
      });

      rpc.resolves({ data: [], error: null });
      expect(await markBrandContextSuggestionReviewed(args(rpc)))
        .to.deep.equal({ matched: false, changed: false });
    });

    it('throws when the client is missing or the RPC fails', async () => {
      await expect(markBrandContextSuggestionReviewed({ ...args(null), postgrestClient: {} }))
        .to.be.rejectedWith('PostgREST client is required');
      const rpc = sinon.stub().resolves({ data: null, error: { message: 'boom' } });
      await expect(markBrandContextSuggestionReviewed(args(rpc)))
        .to.be.rejectedWith('Failed to record brand context suggestion review: boom');
    });
  });
});
