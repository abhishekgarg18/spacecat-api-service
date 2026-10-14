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
import { ErrorWithStatusCode } from '../../../src/support/utils.js';
import { ElementsTransportError } from '../../../src/support/elements/errors.js';
import {
  SEO_ERROR_MESSAGES, SeoError, SeoNetworkError, asUpstreamFailure, errorBody, invalidRequest, isNetworkFailure, legErrorEntry, orgAccessError, projectsCappedMessage, responseTooLargeError, safeError, toSeoError,
} from '../../../src/support/seo/errors.js';

const transport = (status, body, message = `Elements API POST /x failed: ${status}`) => new ElementsTransportError(status, message, body);

describe('seo errors', () => {
  describe('safeError', () => {
    it('strips CR/LF and bounds the length to 200 characters', () => {
      expect(safeError('a\r\nb')).to.equal('ab');
      expect(safeError('x'.repeat(500))).to.have.length(200);
      expect(safeError(undefined)).to.equal('');
    });
  });

  describe('SeoError', () => {
    it('defaults the message to the fixed text of its code and carries the field', () => {
      const e = new SeoError(404, 'seoNotAvailable');
      expect(e.message).to.equal(SEO_ERROR_MESSAGES.seoNotAvailable);
      expect(e.upstreamStatus).to.equal(null);
      expect(errorBody(e)).to.deep.equal({ code: 'seoNotAvailable', message: SEO_ERROR_MESSAGES.seoNotAvailable });
      expect(errorBody(invalidRequest('startDate', 'startDate is required')))
        .to.deep.equal({ code: 'invalidRequest', message: 'startDate is required', field: 'startDate' });
    });

    it('falls back to the upstreamError text for an unknown code', () => {
      expect(new SeoError(502, 'someNewCode').message).to.equal(SEO_ERROR_MESSAGES.upstreamError);
    });

    it('gives each size code its own advice: filters for the tables, a smaller request for the envelope', () => {
      expect(SEO_ERROR_MESSAGES.tooManyKeywords).to.match(/narrow it/);
      expect(SEO_ERROR_MESSAGES.tooManyRows).to.match(/narrow it/);
      expect(SEO_ERROR_MESSAGES.responseTooLarge).to.match(/narrow the request/);
      expect(new Set([SEO_ERROR_MESSAGES.tooManyKeywords, SEO_ERROR_MESSAGES.tooManyRows, SEO_ERROR_MESSAGES.responseTooLarge]).size).to.equal(3);
    });

    it('keeps the log-only detail and the logged flag off the response body', () => {
      const e = new SeoError(502, 'upstreamError', undefined, { detail: 'unexpected element response shape: string' });
      expect(e.detail).to.equal('unexpected element response shape: string');
      expect(e.logged).to.equal(false);
      expect(errorBody(e)).to.deep.equal({ code: 'upstreamError', message: SEO_ERROR_MESSAGES.upstreamError });
      expect(legErrorEntry('b', e)).to.not.have.property('detail');
      expect(new SeoError(500, 'internalServerError').detail).to.equal(undefined);
    });

    it('builds the errors[] entry of a failed leg', () => {
      const e = new SeoError(502, 'upstreamError', undefined, { upstreamStatus: 503 });
      expect(legErrorEntry('rows', e)).to.deep.equal({
        block: 'rows', code: 'upstreamError', status: 503, message: SEO_ERROR_MESSAGES.upstreamError,
      });
      expect(legErrorEntry('rows', new SeoError(504, 'upstreamTimeout')).status).to.equal(null);
    });

    it('reports an internalServerError leg with status 500: a fault of this service, not an upstream answer', () => {
      expect(legErrorEntry('rows', new SeoError(500, 'internalServerError'))).to.deep.equal({
        block: 'rows', code: 'internalServerError', status: 500, message: SEO_ERROR_MESSAGES.internalServerError,
      });
    });

    it('has a fixed message for every code a response can carry', () => {
      ['invalidRequest', 'targetNotInProject', 'unknownDomain', 'unknownTag', 'unknownSegment',
        'projectNotAllowed', 'seoAccessDenied', 'seoNotAvailable', 'seoProductNotEnabled',
        'noDataInWindow', 'unknownOperation', 'brandNotFound', 'orgAccessDenied',
        'organizationNotFound', 'authenticationRequired', 'configurationError', 'upstreamError',
        'upstreamTimeout', 'tooManyKeywords', 'tooManyRows', 'responseTooLarge', 'projectsCapped',
        'internalServerError'].forEach((code) => {
        expect(SEO_ERROR_MESSAGES[code], code).to.be.a('string').and.not.empty;
      });
      expect(SEO_ERROR_MESSAGES).to.not.have.property('invalidProject');
      expect(SEO_ERROR_MESSAGES.projectsCapped).to.equal('The trend covers only the first 10 projects of the brand; pass projectId to read the others');
    });

    it('words the projectsCapped note for the portfolio view it belongs to', () => {
      expect(projectsCappedMessage('trend')).to.equal(SEO_ERROR_MESSAGES.projectsCapped);
      expect(projectsCappedMessage('snapshot')).to.equal('The snapshot covers only the first 10 projects of the brand; pass projectId to read the others');
    });
  });

  describe('orgAccessError', () => {
    it('answers the organization access pre-flight with a code: 403 orgAccessDenied, 404 organizationNotFound', () => {
      expect(orgAccessError(403)).to.include({ status: 403, code: 'orgAccessDenied' });
      expect(orgAccessError(404)).to.include({ status: 404, code: 'organizationNotFound' });
      expect(errorBody(orgAccessError(403))).to.deep.equal({ code: 'orgAccessDenied', message: SEO_ERROR_MESSAGES.orgAccessDenied });
      expect(errorBody(orgAccessError(404))).to.deep.equal({ code: 'organizationNotFound', message: SEO_ERROR_MESSAGES.organizationNotFound });
    });

    it('answers any other pre-flight failure (a missing data-access layer) with 500 internalServerError', () => {
      [500, 400, undefined].forEach((status) => {
        expect(orgAccessError(status), String(status)).to.include({ status: 500, code: 'internalServerError' });
      });
    });
  });

  describe('toSeoError - upstream mapping', () => {
    const cases = [
      ['upstream 401 -> 403 seoAccessDenied', transport(401, 'Unauthorized'), 403, 'seoAccessDenied', 401],
      ['upstream 403 -> 403 seoAccessDenied', transport(403, { message: 'no' }), 403, 'seoAccessDenied', 403],
      ['400 workspace not found for product -> 404 seoProductNotEnabled', transport(400, { message: 'workspace not found for product' }), 404, 'seoProductNotEnabled', 400],
      ['404 date pool not found -> 400 targetNotInProject', transport(404, { message: 'date pool not found' }), 400, 'targetNotInProject', 404],
      ['404 closest date not found -> 404 noDataInWindow', transport(404, { message: 'failed to render queries: closest date not found' }), 404, 'noDataInWindow', 404],
      ['a body that is plain text is classified too', transport(404, 'Date Pool Not Found'), 400, 'targetNotInProject', 404],
      ['upstream 504 -> 504 upstreamTimeout', transport(504, null), 504, 'upstreamTimeout', 504],
      ['upstream 422 -> 502 upstreamError', transport(422, { message: 'request could not be processed' }), 502, 'upstreamError', 422],
      ['upstream 429 is not retried and maps to upstreamError', transport(429, null), 502, 'upstreamError', 429],
      ['upstream 500 -> 502 upstreamError', transport(500, null), 502, 'upstreamError', 500],
      ['an unrelated 404 -> 502 upstreamError', transport(404, { message: 'element not found in workspace' }), 502, 'upstreamError', 404],
      ['an unrelated 400 -> 502 upstreamError', transport(400, { message: 'bad request' }), 502, 'upstreamError', 400],
    ];
    cases.forEach(([name, error, status, code, upstreamStatus]) => {
      it(name, () => {
        const mapped = toSeoError(error);
        expect(mapped).to.include({ status, code, upstreamStatus });
      });
    });

    it('maps the transport timeout to 504 upstreamTimeout with no upstream status', () => {
      const mapped = toSeoError(transport(504, undefined, 'Elements API POST /x timed out after 20000ms'));
      expect(mapped).to.include({ status: 504, code: 'upstreamTimeout', upstreamStatus: null });
    });

    it('maps the response-size guard to the leg size code, else to upstreamError', () => {
      const size = transport(502, undefined, 'Elements API response exceeds configured 8388608-byte limit');
      expect(toSeoError(size, { sizeCode: 'tooManyKeywords' }))
        .to.include({ status: 413, code: 'tooManyKeywords', upstreamStatus: null });
      expect(toSeoError(size, { sizeCode: 'tooManyRows' }))
        .to.include({ status: 413, code: 'tooManyRows', upstreamStatus: null });
      expect(toSeoError(size)).to.include({ status: 502, code: 'upstreamError', upstreamStatus: null });
    });

    it('never puts transport or upstream text in the message', () => {
      const leaky = transport(500, { message: 'workspace 99999999 exploded at host internal.corp' }, 'POST https://www.semrush.com/workspaces/99999999 failed');
      const mapped = toSeoError(leaky);
      expect(mapped.message).to.equal(SEO_ERROR_MESSAGES.upstreamError);
      expect(JSON.stringify(errorBody(mapped))).to.not.match(/99999999|semrush|internal/);
    });
  });

  describe('responseTooLargeError', () => {
    it('advises only parameters the operation accepts', () => {
      expect(responseTooLargeError('trends')).to.include({ status: 413, code: 'responseTooLarge' });
      expect(responseTooLargeError('trends').message).to.match(/shorter date range.*coarser granularity.*fewer metrics/);
      expect(responseTooLargeError('portfolio').message).to.match(/shorter date range.*fewer metrics.*projectId/);
      const rankings = responseTooLargeError('keyword-rankings').message;
      expect(rankings).to.match(/tags.*segmentId.*serpFeatures.*compareDomain/).and.not.match(/intents|granularity|metrics/);
      const pages = responseTooLargeError('landing-pages').message;
      expect(pages).to.match(/tags.*segmentId.*serpFeatures.*urlEquals/).and.not.match(/intents|urlContains|granularity|metrics/);
      expect(responseTooLargeError('traffic-potential').message).to.match(/tags.*segmentId.*serpFeatures/).and.not.match(/intents|urlEquals|granularity/);
    });

    it('falls back to a generic hint for an operation with no table or series to narrow', () => {
      expect(responseTooLargeError('filters').message).to.equal('The response is too large; use a shorter date range or narrower filters');
      expect(responseTooLargeError(undefined).code).to.equal('responseTooLarge');
    });
  });

  describe('network failures', () => {
    it('maps a SeoNetworkError to 502 upstreamError with no upstream status and a fixed message', () => {
      const e = new SeoNetworkError(new TypeError('fetch failed'), { method: 'GET', endpoint: '/x' });
      const mapped = toSeoError(e);
      expect(mapped).to.include({ status: 502, code: 'upstreamError', upstreamStatus: null });
      expect(mapped.message).to.equal(SEO_ERROR_MESSAGES.upstreamError);
      expect(legErrorEntry('b', mapped)).to.deep.equal({
        block: 'b', code: 'upstreamError', status: null, message: SEO_ERROR_MESSAGES.upstreamError,
      });
    });

    it('is an ElementsTransportError carrying the request descriptor and the cause, for the upstream log line', () => {
      const cause = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
      const e = new SeoNetworkError(cause, { method: 'POST', elementId: 'el-1', attempts: 1 });
      expect(e).to.be.instanceOf(ElementsTransportError);
      expect(e).to.include({
        name: 'SeoNetworkError', method: 'POST', elementId: 'el-1', cause,
      });
      expect(e.status).to.equal(undefined);
      expect(e.message).to.equal('Data source request failed: ECONNRESET');
    });

    it('names the reason from the cause code, the error code or its message, else "unknown"', () => {
      expect(new SeoNetworkError(Object.assign(new Error('x'), { code: 'ENOTFOUND' })).message).to.match(/ENOTFOUND$/);
      expect(new SeoNetworkError(new Error('socket hang up')).message).to.match(/socket hang up$/);
      expect(new SeoNetworkError(undefined).message).to.match(/unknown$/);
    });

    it('asUpstreamFailure passes the typed failures through and wraps a network failure', () => {
      const typed = [new SeoError(504, 'upstreamTimeout'), transport(500, null), new ErrorWithStatusCode('cfg', 503)];
      typed.forEach((e) => expect(asUpstreamFailure(e, {})).to.equal(e));
      const wrapped = asUpstreamFailure(new TypeError('fetch failed'), { method: 'GET' });
      expect(wrapped).to.be.instanceOf(SeoNetworkError);
      expect(wrapped.method).to.equal('GET');
    });

    it('asUpstreamFailure leaves a local fault untouched, so it is answered as a 500 and not as an upstream failure', () => {
      const circular = {};
      circular.self = circular;
      let serialisation;
      try {
        JSON.stringify(circular);
      } catch (e) {
        serialisation = e;
      }
      expect(serialisation).to.be.instanceOf(TypeError);
      [serialisation, new TypeError("Cannot read properties of undefined (reading 'x')"), new RangeError('too deep'), new Error('boom'), 'a string', null].forEach((e) => {
        const out = asUpstreamFailure(e, { method: 'POST' });
        expect(out).to.equal(e);
        expect(toSeoError(out)).to.include({ status: 500, code: 'internalServerError' });
      });
    });

    describe('isNetworkFailure', () => {
      const withCode = (code, Type = Error) => Object.assign(new Type('x'), { code });
      const withCause = (code) => Object.assign(new TypeError('x'), { cause: Object.assign(new Error('socket'), { code }) });

      it('recognises what undici rejects a failed fetch and a cut-off body with', () => {
        expect(isNetworkFailure(new TypeError('fetch failed'))).to.equal(true);
        expect(isNetworkFailure(new TypeError('terminated'))).to.equal(true);
      });

      it('recognises a socket or DNS error code on the error or on its cause', () => {
        ['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].forEach((code) => {
          expect(isNetworkFailure(withCode(code)), code).to.equal(true);
          expect(isNetworkFailure(withCause(code)), `cause ${code}`).to.equal(true);
        });
      });

      it('does not take a local TypeError, an unrelated code or a non-error for the network', () => {
        expect(isNetworkFailure(new TypeError('Do not know how to serialize a BigInt'))).to.equal(false);
        expect(isNetworkFailure(new TypeError('Invalid URL'))).to.equal(false);
        expect(isNetworkFailure(new Error('fetch failed'))).to.equal(false);
        expect(isNetworkFailure(withCode('ERR_INVALID_URL', TypeError))).to.equal(false);
        expect(isNetworkFailure(withCode('ERR_INVALID_ARG_TYPE', TypeError))).to.equal(false);
        expect(isNetworkFailure(withCode(1234))).to.equal(false);
        expect(isNetworkFailure(new Error('x'))).to.equal(false);
        expect(isNetworkFailure('fetch failed')).to.equal(false);
        expect(isNetworkFailure(null)).to.equal(false);
        expect(isNetworkFailure(undefined)).to.equal(false);
      });
    });
  });

  describe('toSeoError - other errors', () => {
    it('passes a SeoError through', () => {
      const e = new SeoError(400, 'unknownTag');
      expect(toSeoError(e)).to.equal(e);
    });

    it('maps a 5xx ErrorWithStatusCode (misconfiguration) to a fixed configurationError', () => {
      const mapped = toSeoError(new ErrorWithStatusCode('SEMRUSH_PROJECTS_BASE_URL is not set', 503));
      expect(mapped).to.include({ status: 503, code: 'configurationError' });
      expect(mapped.message).to.equal(SEO_ERROR_MESSAGES.configurationError);
    });

    it('answers every 5xx a helper raises as 503 configurationError, so a client never reads it as a retryable outage or an internal error', () => {
      [500, 502, 503].forEach((status) => {
        const mapped = toSeoError(new ErrorWithStatusCode('misconfigured', status));
        expect(mapped, String(status)).to.include({ status: 503, code: 'configurationError' });
        expect(mapped.message).to.equal(SEO_ERROR_MESSAGES.configurationError);
      });
    });

    it('maps a 401 to authenticationRequired, keeping an explicit code', () => {
      expect(toSeoError(new ErrorWithStatusCode('Invalid or expired promise token', 401)))
        .to.include({ status: 401, code: 'authenticationRequired' });
      const coded = new ErrorWithStatusCode('send the header', 401);
      coded.code = 'promiseTokenRequired';
      const mapped = toSeoError(coded);
      expect(mapped.code).to.equal('promiseTokenRequired');
      expect(mapped.message).to.equal(SEO_ERROR_MESSAGES.authenticationRequired);
    });

    it('maps a 400 that is an unknown promise audience to invalidRequest on the audience header', () => {
      const mapped = toSeoError(new ErrorWithStatusCode('Unknown promise audience: evil', 400));
      expect(mapped).to.include({ status: 400, code: 'invalidRequest', field: 'x-promise-audience' });
      expect(mapped.message).to.not.include('evil');
    });

    it('maps any other 400 to a plain invalidRequest, not to an audience header problem', () => {
      const mapped = toSeoError(new ErrorWithStatusCode('Missing promise token', 400));
      expect(mapped).to.include({ status: 400, code: 'invalidRequest' });
      expect(mapped.field).to.equal(undefined);
      expect(mapped.message).to.equal(SEO_ERROR_MESSAGES.invalidRequest);
    });

    it('maps any other client status to a generic fixed message', () => {
      const mapped = toSeoError(new ErrorWithStatusCode('teapot', 418));
      expect(mapped).to.include({ status: 418, code: 'invalidRequest' });
      expect(mapped.message).to.equal(SEO_ERROR_MESSAGES.invalidRequest);
      const coded = new ErrorWithStatusCode('x', 409);
      coded.code = 'conflict';
      expect(toSeoError(coded).code).to.equal('conflict');
    });

    it('maps every unexpected error to 500 internalServerError, wherever it was raised', () => {
      [new TypeError('boom'), new Error('x'), new RangeError('y'), 'a string', undefined, null].forEach((e) => {
        const mapped = toSeoError(e);
        expect(mapped, String(e)).to.include({ status: 500, code: 'internalServerError' });
        expect(mapped.message).to.equal(SEO_ERROR_MESSAGES.internalServerError);
      });
    });

    it('keeps the size code out of the way of an unexpected error', () => {
      expect(toSeoError(new TypeError('boom'), { sizeCode: 'tooManyRows' })).to.include({ status: 500, code: 'internalServerError' });
    });

    it('treats a non-integer ErrorWithStatusCode status as a client error', () => {
      expect(toSeoError(new ErrorWithStatusCode('x', undefined)).status).to.equal(400);
    });
  });
});
