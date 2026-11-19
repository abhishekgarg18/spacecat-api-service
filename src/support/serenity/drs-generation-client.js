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

import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import * as imsClientModule from '@adobe-aem-sites/spacecat-shared-ims-client';
import { retryableJobError } from './async-job-runner.js';
import { emitMetric, resolveEnvironment } from '../metrics-emf.js';
import { readFeatureFlagScopes, resolveFlagRowForBrand } from '../feature-flags-storage.js';

// ImsClient is a runtime value (its constructor + getServiceAccessTokenV3 method)
// but the package's .d.ts re-exports it as a type only, so tsc can't see it as a
// value — the same gotcha as spacecat-shared-data-access's models (see
// site-linkage.js). Reach it through the namespace and assert the one shape this
// module depends on, rather than a bare `{ImsClient}` named import.
/**
 * @typedef {new (config: object, log: object) => {
 *   getServiceAccessTokenV3(): Promise<{ access_token: string }>
 * }} ImsClientCtor
 */
const { ImsClient } = /** @type {{ ImsClient: ImsClientCtor }} */ (
  /** @type {unknown} */ (imsClientModule)
);

/**
 * Client for the stateless SYNCHRONOUS DRS prompt-generation service
 * (adobe-rnd/llmo-data-retrieval-service#3165). api-service has no
 * prompt-generation LLM and no language detector, so DRS owns generation, the
 * language gate, and the quality/guardrail filtering, and returns a validated
 * batch. This module is the api-service side of that boundary: it bundles the
 * server-resolved seeds and invokes DRS — by default the Lambda with
 * `RequestResponse` (bounded, synchronous — NOT an enqueue-and-await of a DRS
 * job); see {@link MYSTIQUE_ONBOARDING_PAID_ROUTE_ENABLED_ENV} for the newer
 * Mystique HTTP transport, which carries the identical wire contract.
 *
 * SECURITY INVARIANT: **no promise token and no raw end-user IMS token ever
 * crosses this boundary.** DRS/Mystique receive only catalogue seeds +
 * brand/market facts in the request BODY; the write-scoped Semrush access
 * token is exchanged AFTER this call returns, in the worker, immediately
 * before the Semrush writes. The Mystique HTTP transport's own S2S
 * `client_credentials` bearer token (this service's machine identity, not an
 * end-user or promise token) is unrelated to this invariant — it authenticates
 * the HTTP call itself (an `Authorization` header), never touches the request
 * body, and is exchanged fresh per invoke from this service's own registered
 * credential (see {@link MYSTIQUE_ONBOARDING_PAID_IMS_CLIENT_ID_ENV}).
 */

/**
 * Env/config key carrying the DRS generation Lambda's FULL cross-account ARN. Made a
 * config value (env/context) because the actual cross-account `lambda:InvokeFunction`
 * wiring lands in spacecat-infrastructure#780 — this repo must not hard-code an ARN.
 *
 * MUST be the DRS Lambda's full ARN
 * (`arn:aws:lambda:<region>:<drs-account-id>:function:drs-v2-PromptGenerationSemrushMarket-<env>`),
 * NOT a bare function name: the worker invokes with a region-only `LambdaClient` and
 * no cross-account creds (cross-account invoke works via the IAM grant + DRS resource
 * policy), so a bare name resolves in the CALLER's own account (spacecat) and fails
 * `ResourceNotFound`. This value must equal infra#780's `drs_generation_lambda_arn`
 * (the same Lambda, referenced from both sides). {@link isFullLambdaArn} fail-fast
 * guards it at the invoke seam.
 */
export const DRS_GENERATION_TARGET_ENV = 'DRS_PROMPT_GENERATION_FUNCTION';

/**
 * Matches a full Lambda ARN: `arn:aws:lambda:<region>:<12-digit-account>:function:<name>`
 * with an optional `:<version|alias>` suffix. A bare function name (or any value
 * lacking the `arn:aws:lambda:` prefix and 12-digit account segment) fails, because
 * the cross-account invoke path requires the ARN — see {@link DRS_GENERATION_TARGET_ENV}.
 */
const FULL_LAMBDA_ARN_RE = /^arn:aws:lambda:[a-z0-9-]+:\d{12}:function:[a-zA-Z0-9-_]+(:[a-zA-Z0-9-_$]+)?$/;

/**
 * True when `value` is a full Lambda ARN (cross-account-invocable), false for a bare
 * name or a malformed value.
 * @param {string} value
 * @returns {boolean}
 */
export function isFullLambdaArn(value) {
  return typeof value === 'string' && FULL_LAMBDA_ARN_RE.test(value);
}

/**
 * Describes the SHAPE of a misconfigured target for an ops log WITHOUT echoing the
 * full value (it may carry an account id) — enough to diagnose "bare name vs
 * malformed ARN" at a glance.
 * @param {string} value
 * @returns {{ startsWithArn: boolean, colonSegments: number, length: number }}
 */
function describeTargetShape(value) {
  const str = typeof value === 'string' ? value : '';
  return {
    startsWithArn: str.startsWith('arn:aws:lambda:'),
    colonSegments: str.split(':').length,
    length: str.length,
  };
}

/**
 * CloudWatch namespace the worker's DRS-invoke metrics land in — the alarms in
 * spacecat-infrastructure#780 read `DRSInvokeFailure` (Count) and
 * `DRSInvokeDurationMs` (Milliseconds) here. DRS emits no stuck/DLQ signal by
 * design, so these observability points must live on the api-service worker.
 */
export const METRICS_NAMESPACE = 'SpacecatSerenityMarketWorker';

/**
 * Client-side budget for a single DRS invoke, sized to fit UNDER the worker Lambda
 * timeout with headroom for the Semrush write/publish phase — the timeout nesting
 * spacecat-infrastructure#780 asserts is `worker 900s > (DRS 300s + writes 120s)`.
 * Enforced via an abort signal so a hung DRS invoke can't consume the whole run.
 */
export const DRS_INVOKE_TIMEOUT_MS = 300 * 1000;

/** Env key overriding the generation model sent to DRS. */
export const DRS_MODEL_ENV = 'DRS_PROMPT_GENERATION_MODEL';

/**
 * TODO(vas): remove this flag, {@link createMystiqueHttpInvoker}, and
 * {@link createLambdaInvoker} once onboarding_paid fully cuts over to the
 * Mystique HTTP route and the DRS Lambda path is decommissioned.
 *
 * Env flag selecting the Mystique HTTP route over the legacy DRS Lambda invoke.
 * Default (unset/anything other than the literal string `"true"`) is the
 * existing Lambda path — ZERO behavior change for current production traffic
 * until this is deliberately flipped. Mystique's route was built to byte-match
 * the DRS Lambda's own request/response contract (see {@link toDrsRequestPayload}),
 * so this is a pure transport swap: everything downstream of the invoker
 * (verdict/error mapping, metrics, retry classification) is unchanged either way.
 */
export const MYSTIQUE_ONBOARDING_PAID_ROUTE_ENABLED_ENV = 'MYSTIQUE_ONBOARDING_PAID_ROUTE_ENABLED';

/**
 * Per-brand/org canary gate on top of {@link MYSTIQUE_ONBOARDING_PAID_ROUTE_ENABLED_ENV}.
 * The env flag is a pipeline-wide kill switch (every org/brand at once, mysticat-architecture#207
 * §3.2); this flag narrows it to individual real brands, via the SAME generic `feature_flags`
 * table (product/flag_name/organization_id/brand_id) onboarding_plg's and citation_attempt's own
 * canaries already use (see `llmo_onboarding_plg_projector.py`'s `_require_feature_flag_enabled`).
 * A brand with no row is NOT canaried (fail closed) — this route writes directly to a real
 * customer's live Semrush account, so an unflagged brand must keep using the legacy DRS Lambda
 * path, never the reverse.
 */
export const ONBOARDING_PAID_MYSTIQUE_CANARY_FLAG_PRODUCT = 'LLMO';
export const ONBOARDING_PAID_MYSTIQUE_CANARY_FLAG_NAME = 'onboarding_paid_mystique_route';

/** Env key carrying Mystique's base URL (e.g. `https://m.adobe.io`). */
export const MYSTIQUE_API_BASE_URL_ENV = 'MYSTIQUE_API_BASE_URL';

/**
 * Mystique's onboarding_paid generation route path, appended to
 * {@link MYSTIQUE_API_BASE_URL_ENV}.
 */
export const MYSTIQUE_ONBOARDING_PAID_ROUTE_PATH = '/v1/control/onboarding-paid/semrush-market/generate';

/**
 * Env keys carrying this service's registered Mystique S2S credential (IMS
 * `client_credentials`).
 */
export const MYSTIQUE_ONBOARDING_PAID_IMS_CLIENT_ID_ENV = 'MYSTIQUE_ONBOARDING_PAID_IMS_CLIENT_ID';
export const MYSTIQUE_ONBOARDING_PAID_IMS_CLIENT_SECRET_ENV = 'MYSTIQUE_ONBOARDING_PAID_IMS_CLIENT_SECRET';
/** Optional — omitted scope lets IMS apply the credential's own registered default scope set. */
export const MYSTIQUE_ONBOARDING_PAID_IMS_SCOPE_ENV = 'MYSTIQUE_ONBOARDING_PAID_IMS_SCOPE';

/** Default generation model (matches the canonical contract fixture). */
export const DEFAULT_DRS_MODEL = 'gpt-5-nano';

/**
 * The DRS-priced model allowlist. `model` is api-service-owned, and DRS returns a
 * terminal `gate_error` (`invalid_model:<name>`) for anything outside this set, so
 * we validate at the seam and fall back to the safe default rather than discovering
 * a config typo as a terminal generation failure (DRS #3194 contract).
 */
export const DRS_PRICED_MODELS = Object.freeze([
  'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5-nano',
]);

/**
 * Resolves the generation model, guaranteed to be in {@link DRS_PRICED_MODELS}:
 * an explicit request model, else the `DRS_PROMPT_GENERATION_MODEL` env, else the
 * default — and any value outside the priced set falls back to {@link DEFAULT_DRS_MODEL}.
 * @param {DrsGenerationRequest} request
 * @param {Record<string, any>} [env]
 * @returns {string} a priced model id.
 */
export function resolveDrsModel(request, env = {}) {
  const requested = request.model ?? env?.[DRS_MODEL_ENV] ?? DEFAULT_DRS_MODEL;
  return DRS_PRICED_MODELS.includes(requested) ? requested : DEFAULT_DRS_MODEL;
}

/**
 * Maps the semantic (camelCase) generation request the worker assembles onto the
 * EXACT snake_case wire payload the DRS Lambda consumes — the canonical contract
 * pinned in `test/fixtures/semrush_market_generation_contract.json` (DRS #3194).
 * Centralised here (not the handler) so the wire contract lives with the client
 * and the fixture test asserts against a single mapping.
 *
 * NOTES (per the fixture's contract-semantics): `imsOrgId` stays camelCase INSIDE
 * `metadata`; `market_country` is the ISO 3166-1 alpha-2 CODE (DRS resolves the
 * display name internally); `audience` is OPTIONAL and OMITTED when absent (DRS
 * proceeds without audience guidance); `model` is validated against the priced set.
 *
 * @param {DrsGenerationRequest} request - the server-resolved semantic request.
 * @param {Record<string, any>} [env] - context env (for the model default).
 * @returns {object} the canonical wire payload.
 */
export function toDrsRequestPayload(request, env = {}) {
  const payload = {
    site_id: request.siteId,
    brand: request.brand,
    brand_aliases: Array.isArray(request.aliases) ? request.aliases : [],
    base_url: request.baseUrl,
    market_country: request.market,
    language_code: request.languageCode,
    num_prompts: request.count,
    model: resolveDrsModel(request, env),
    catalogue_seeds: (Array.isArray(request.seeds) ? request.seeds : []).map((s) => ({
      topic: s.topic,
      volume: s.volume,
      example_prompts: Array.isArray(s.examplePrompts) ? s.examplePrompts : [],
    })),
    catalogue_status: request.catalogueStatus ?? 'populated',
    metadata: { imsOrgId: request.imsOrgId },
  };
  // audience is optional — include it ONLY when the caller actually has one, so the
  // wire payload matches the fixture (which omits the key at onboarding).
  if (request.audience !== undefined && request.audience !== null) {
    payload.audience = request.audience;
  }
  return payload;
}

/**
 * @typedef {object} DrsGenerationRequest
 * @property {Array<{ topic: string, volume?: number, examplePrompts?: string[] }>} seeds
 *   bounded/deduped catalogue seeds (topic + volume + example prompts).
 * @property {string} brand - brand display name.
 * @property {string[]} [aliases] - brand aliases.
 * @property {string} baseUrl - brand base URL.
 * @property {string} [subpath] - market subpath, if any (NOT sent — not in the wire contract).
 * @property {string} market - market country (mapped to `market_country`).
 * @property {string} languageCode - the AUTHORITATIVE language code (api-service resolves it).
 * @property {string} [audience] - audience descriptor.
 * @property {number} count - desired prompt count (mapped to `num_prompts`).
 * @property {string} [model] - generation model override (else env/default).
 * @property {string} [catalogueStatus] - catalogue status (default `populated`).
 * @property {string} siteId - SpaceCat site id.
 * @property {string} imsOrgId - IMS org id.
 * @property {string} [organizationId] - SpaceCat org id (matches `organizations.id`), used ONLY
 *   to resolve the per-brand Mystique canary flag — see
 *   {@link ONBOARDING_PAID_MYSTIQUE_CANARY_FLAG_NAME}. Absent keeps legacy DRS routing.
 * @property {string} [brandId] - SpaceCat brand id; absent uses the organization-level flag row.
 */

/**
 * @typedef {object} DrsGenerationResult
 * @property {Array<{ prompt: string, category?: string }>} prompts - validated prompts.
 * @property {Array<object>} [languageEvidence] - transient per-prompt evidence,
 *   aligned with `prompts` (index i ↔ prompts[i]); NOT persisted.
 * @property {{ verdict: 'ship'|'held'|'gate_error',
 *   error_category?: 'retryable'|'terminal' }} shipSummary
 */

/**
 * A terminal DRS outcome — a `held` / `gate_error` verdict, or a `terminal`
 * `error_category`. The job must FAIL (never retry, never publish an empty
 * market). Distinct from a {@link retryableJobError}.
 */
export class DrsGenerationTerminalError extends Error {
  /**
   * @param {string} message
   * @param {object} [details] - `{ code, verdict, errorCategory }`. `code` is the
   *   public error code the polling DTO surfaces so the UI can distinguish the
   *   terminal outcomes (held vs a hard failure); defaults to the generic
   *   `DRS_GENERATION_TERMINAL`.
   */
  constructor(message, details = {}) {
    super(message);
    this.name = 'DrsGenerationTerminalError';
    /** @type {any} */ (this).code = details.code ?? 'DRS_GENERATION_TERMINAL';
    /** @type {any} */ (this).details = details;
  }
}

/**
 * Public error codes for the terminal generation outcomes, so the polling DTO's
 * `error.code` lets the UI (project-elmo-ui#3071) render distinct states:
 *   - `PROMPT_GENERATION_HELD`     — DRS `held` verdict (a soft quality hold) → UI "held".
 *   - `PROMPT_GENERATION_GATE_ERROR` — DRS terminal `gate_error` → UI "failed".
 *   - `PROMPT_GENERATION_EMPTY`    — DRS shipped zero prompts → UI "failed".
 *   - `DRS_GENERATION_TERMINAL`    — a config/contract failure (target unset) → UI "failed".
 *   - `DRS_INVALID_TARGET`         — the target is set but not a full cross-account
 *     ARN (would misroute to the caller account) → UI "failed"; ops must fix config.
 * (`NEEDS_REAUTH` is separate — the runner sets it, and the DTO flags `needsReauth: true`.)
 */
export const GENERATION_ERROR_CODE = Object.freeze({
  HELD: 'PROMPT_GENERATION_HELD',
  GATE_ERROR: 'PROMPT_GENERATION_GATE_ERROR',
  EMPTY: 'PROMPT_GENERATION_EMPTY',
  TERMINAL: 'DRS_GENERATION_TERMINAL',
  INVALID_TARGET: 'DRS_INVALID_TARGET',
});

/**
 * Default AWS-SDK-backed invoker: constructs a `LambdaClient` for the worker's
 * region and issues a synchronous (`RequestResponse`) invoke. Region comes from
 * `context.runtime.region` (populated by helix-universal), matching the
 * `s3ClientWrapper` / `sqsWrapper` convention. `functionName` is the DRS Lambda's
 * FULL cross-account ARN (validated by {@link isFullLambdaArn} before this is
 * reached) — the region-only client carries no cross-account creds, so a bare name
 * would resolve in the caller account and fail `ResourceNotFound`.
 *
 * @param {object} context
 * @returns {(functionName: string, payload: object) => Promise<object>} parsed JSON body.
 */
export function createLambdaInvoker(context) {
  const region = context?.runtime?.region;
  const client = new LambdaClient({ region });
  return async (functionName, payload) => {
    // Bound the invoke with an abort signal so a hung DRS call can't consume the
    // whole worker budget (DRS_INVOKE_TIMEOUT_MS). AbortSignal.timeout is Node 18+.
    const abortSignal = AbortSignal.timeout(DRS_INVOKE_TIMEOUT_MS);
    let response;
    try {
      response = await client.send(new InvokeCommand({
        FunctionName: functionName,
        InvocationType: 'RequestResponse',
        Payload: Buffer.from(JSON.stringify(payload)),
      }), { abortSignal });
    } catch (error) {
      // A timeout/abort or transport error is transient — retry within the bound.
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw retryableJobError(`DRS generation invoke timed out after ${DRS_INVOKE_TIMEOUT_MS}ms`);
      }
      throw error;
    }

    // A Lambda-level failure (unhandled exception, init failure) or a non-200
    // status is transport-shaped: transient by default, so retry within the
    // job-level attempt bound rather than failing terminally.
    if (response.FunctionError || (response.StatusCode && response.StatusCode >= 300)) {
      const body = response.Payload ? Buffer.from(response.Payload).toString('utf8') : '';
      throw retryableJobError(
        `DRS generation invoke failed (FunctionError=${response.FunctionError ?? 'none'}, `
        + `status=${response.StatusCode}): ${body.slice(0, 500)}`,
      );
    }

    const raw = response.Payload ? Buffer.from(response.Payload).toString('utf8') : '';
    if (!raw) {
      throw retryableJobError('DRS generation invoke returned an empty payload');
    }
    try {
      return JSON.parse(raw);
    } catch (e) {
      // A non-JSON body is a contract violation, not a transient blip — terminal.
      throw new DrsGenerationTerminalError(`DRS generation returned non-JSON payload: ${e.message}`);
    }
  };
}

/**
 * HTTP-backed invoker calling Mystique's onboarding_paid route directly, instead of
 * the DRS Lambda — see {@link MYSTIQUE_ONBOARDING_PAID_ROUTE_ENABLED_ENV}. Obtains a
 * plain IMS `client_credentials` token (no `org_id` — Mystique's auth gate gates on
 * the client_id alone, the same shape as BrandAid's own registered credential, NOT
 * an org-scoped Service Principal exchange) and POSTs the same wire payload DRS
 * already consumes. Same response-shape handling as {@link createLambdaInvoker}:
 * {@link unwrapDrsBody} tolerates both a direct JSON body and a `{statusCode,body}`
 * proxy shape, so no caller-side changes were needed there.
 *
 * @param {object} context - worker context (`env`, `log`).
 * @returns {(functionName: string, payload: object) => Promise<object>} parsed JSON body
 *   (`functionName` is accepted only to match {@link createLambdaInvoker}'s invoker
 *   signature — this transport ignores it, there is no Lambda function name).
 */
export function createMystiqueHttpInvoker(context) {
  const { env, log } = context;
  const baseUrl = env?.[MYSTIQUE_API_BASE_URL_ENV];
  if (!baseUrl) {
    throw new DrsGenerationTerminalError(
      `Mystique base URL not configured (${MYSTIQUE_API_BASE_URL_ENV} unset)`,
    );
  }
  const imsClient = new ImsClient({
    imsHost: env?.IMS_HOST,
    clientId: env?.[MYSTIQUE_ONBOARDING_PAID_IMS_CLIENT_ID_ENV],
    clientSecret: env?.[MYSTIQUE_ONBOARDING_PAID_IMS_CLIENT_SECRET_ENV],
    scope: env?.[MYSTIQUE_ONBOARDING_PAID_IMS_SCOPE_ENV],
  }, log);

  return async (_functionName, payload) => {
    const abortSignal = AbortSignal.timeout(DRS_INVOKE_TIMEOUT_MS);
    let accessToken;
    try {
      ({ access_token: accessToken } = await imsClient.getServiceAccessTokenV3());
    } catch (error) {
      // An IMS outage/misconfig is transient from the job's perspective — retry
      // within the bound, same posture as a transport error below.
      throw retryableJobError(`Mystique onboarding_paid IMS token exchange failed: ${error.message}`);
    }

    let response;
    try {
      response = await fetch(new URL(MYSTIQUE_ONBOARDING_PAID_ROUTE_PATH, baseUrl), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(payload),
        signal: abortSignal,
      });
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        throw retryableJobError(`Mystique onboarding_paid invoke timed out after ${DRS_INVOKE_TIMEOUT_MS}ms`);
      }
      // A network-level failure is transport-shaped — transient by default, same
      // posture as the Lambda invoker's own transport-error handling.
      throw retryableJobError(`Mystique onboarding_paid invoke failed (network): ${error.message}`);
    }

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw retryableJobError(
        `Mystique onboarding_paid invoke failed (status=${response.status}): ${body.slice(0, 500)}`,
      );
    }

    try {
      return await response.json();
    } catch (e) {
      // A non-JSON body is a contract violation, not a transient blip — terminal.
      throw new DrsGenerationTerminalError(`Mystique onboarding_paid invoke returned non-JSON payload: ${e.message}`);
    }
  };
}

/**
 * Normalises the many shapes an AWS Lambda proxy/direct response can take into the
 * DRS body. A direct invoke returns the handler's return value verbatim; an
 * API-Gateway-proxy-shaped Lambda wraps it under `{ statusCode, body }` where
 * `body` is a JSON string. Tolerate both.
 * @param {any} parsed
 * @returns {any}
 */
function unwrapDrsBody(parsed) {
  if (parsed && typeof parsed === 'object' && typeof parsed.statusCode === 'number') {
    const { body } = parsed;
    if (parsed.statusCode >= 300) {
      throw retryableJobError(`DRS generation returned status ${parsed.statusCode}`);
    }
    if (typeof body === 'string') {
      try {
        return JSON.parse(body);
      } catch (e) {
        throw new DrsGenerationTerminalError(`DRS generation body not JSON: ${e.message}`);
      }
    }
    return body ?? {};
  }
  return parsed;
}

/**
 * Resolves {@link ONBOARDING_PAID_MYSTIQUE_CANARY_FLAG_NAME} for a brand, falling back
 * to its organization's row when no brand override applies. Missing organizationId,
 * missing PostgREST client, or lookup errors retain legacy DRS routing.
 * @param {object} context - worker context (`dataAccess`, `log`).
 * @param {string} [organizationId] - absent fails closed without a lookup.
 * @param {string} [brandId] - absent uses the organization-level row.
 * @returns {Promise<boolean>}
 */
async function isOnboardingPaidMystiqueBrandCanaried(context, organizationId, brandId) {
  const postgrestClient = context?.dataAccess?.services?.postgrestClient;
  if (!organizationId || !postgrestClient?.from) {
    return false;
  }
  try {
    const scopes = await readFeatureFlagScopes({
      organizationId,
      product: ONBOARDING_PAID_MYSTIQUE_CANARY_FLAG_PRODUCT,
      flagName: ONBOARDING_PAID_MYSTIQUE_CANARY_FLAG_NAME,
      postgrestClient,
    });
    const row = resolveFlagRowForBrand(scopes, brandId);
    return row?.flag_value === true;
  } catch (e) {
    context?.log?.warn?.(
      '[drs-generation] onboarding_paid canary flag lookup failed; keeping legacy DRS transport',
      { error: e?.message },
    );
    return false;
  }
}

/**
 * Invokes DRS (or, once {@link MYSTIQUE_ONBOARDING_PAID_ROUTE_ENABLED_ENV} is
 * `"true"` AND the request's brand is canaried onto
 * {@link ONBOARDING_PAID_MYSTIQUE_CANARY_FLAG_NAME}, Mystique's onboarding_paid route)
 * generation and returns the validated batch, or throws a typed retryable/terminal error derived
 * from `ship_summary`.
 *
 * @param {object} context - worker context (`env`, `runtime`, `log`).
 * @param {DrsGenerationRequest} request - the server-resolved generation request
 *   (NO token — see the security invariant above).
 * @param {object} [opts]
 * @param {(functionName: string, payload: object) => Promise<object>} [opts.invoke]
 *   - injectable invoker (defaults to {@link createLambdaInvoker} or
 *   {@link createMystiqueHttpInvoker} per the flag above); the seam unit tests
 *   drive without a live Lambda or a live Mystique.
 * @returns {Promise<DrsGenerationResult>}
 * @throws {Error} `retryableJobError` on a retryable outcome;
 *   {@link DrsGenerationTerminalError} on terminal.
 */
export async function invokeDrsGeneration(context, request, { invoke } = {}) {
  const { env, log } = context;
  const envRouteEnabled = env?.[MYSTIQUE_ONBOARDING_PAID_ROUTE_ENABLED_ENV] === 'true';
  // The env flag is the pipeline-wide kill switch (mysticat-architecture#207 §3.2); the
  // per-brand canary flag narrows it further so individual real brands can be flipped onto
  // Mystique before a pipeline-wide cutover. Skipped entirely (no DB round trip) when the env
  // flag itself is off, which is the case everywhere today.
  const useMystiqueRoute = envRouteEnabled && await isOnboardingPaidMystiqueBrandCanaried(
    context,
    request.organizationId,
    request.brandId,
  );

  // The Lambda ARN target only applies to the legacy DRS transport — the Mystique
  // HTTP invoker has no function name and reads its own target from
  // MYSTIQUE_API_BASE_URL_ENV instead (validated inside createMystiqueHttpInvoker).
  let functionName;
  if (!useMystiqueRoute) {
    functionName = env?.[DRS_GENERATION_TARGET_ENV];
    if (!functionName) {
      // A missing target is an environment-readiness defect (infra#780) — terminal,
      // never retry a permanent misconfiguration forever.
      throw new DrsGenerationTerminalError(
        `DRS generation target not configured (${DRS_GENERATION_TARGET_ENV} unset)`,
      );
    }
    if (!isFullLambdaArn(functionName)) {
      // The target is set but is NOT a full cross-account ARN. The worker invokes with a
      // region-only client and no cross-account creds, so a bare name resolves in the
      // caller's OWN account (spacecat) and fails with a confusing AWS `ResourceNotFound`
      // mid-invoke — almost certainly a misconfiguration for this cross-account path
      // (see DRS_GENERATION_TARGET_ENV). Fail fast, terminally, with a clear code; log
      // the value's SHAPE (never the full value — it may carry an account id) for ops.
      log?.warn?.('[drs-generation] invalid DRS target: not a full cross-account Lambda ARN', {
        env: DRS_GENERATION_TARGET_ENV,
        shape: describeTargetShape(functionName),
      });
      throw new DrsGenerationTerminalError(
        `DRS generation target is not a full Lambda ARN (${DRS_GENERATION_TARGET_ENV} must be `
        + 'arn:aws:lambda:<region>:<drs-account-id>:function:<name>; a bare name resolves in '
        + 'the caller account and fails)',
        { code: GENERATION_ERROR_CODE.INVALID_TARGET },
      );
    }
  }

  // Best-effort EMF metrics (spacecat-infrastructure#780 alarms read these). Both
  // `DRSInvokeDurationMs` and `DRSInvokeFailure` carry ONLY the EMF `Environment`
  // dimension (lowercase dev|stage|prod); the infra alarms match on
  // `dimensions={Environment=<env>}` and read the plain metric — no Reason dimension.
  const metricsOpts = { environment: resolveEnvironment(env), namespace: METRICS_NAMESPACE };
  // `DRSInvokeFailure` is the PAGING metric — it must fire ONLY on a genuine
  // failure (a transport/invoke error, or a terminal `gate_error`), NEVER on
  // `ship` or `held`. `held` is fail-OPEN: a successful invoke whose substance
  // layer legitimately held the prompts — counting it here would page on-call for
  // every normal held market (spacecat-infrastructure#780 taxonomy). Both metrics
  // carry only the EMF `Environment` dimension; the failure reason lives in the
  // structured log, not a metric dimension.
  const emitFailure = (reason) => {
    log?.warn?.('[drs-generation] invoke failure', { reason, market: request.market, siteId: request.siteId });
    try {
      emitMetric({ name: 'DRSInvokeFailure', value: 1 }, metricsOpts);
    } catch { /* metrics are best-effort, never mask the real error */ }
  };

  // Warn (once) if a configured model was out of the priced set and got clamped to
  // the safe default — so a config typo is observable rather than silent.
  const requestedModel = request.model ?? env?.[DRS_MODEL_ENV] ?? DEFAULT_DRS_MODEL;
  if (!DRS_PRICED_MODELS.includes(requestedModel)) {
    log?.warn?.(`[drs-generation] model '${requestedModel}' is not in the DRS priced set; falling back to ${DEFAULT_DRS_MODEL}`);
  }

  const invoker = invoke ?? (
    useMystiqueRoute ? createMystiqueHttpInvoker(context) : createLambdaInvoker(context)
  );
  const wirePayload = toDrsRequestPayload(request, env);
  const startedAt = Date.now();
  let parsed;
  try {
    parsed = await invoker(functionName, wirePayload);
  } catch (error) {
    // A transport/invoke error (including a timeout) is a genuine failure.
    emitFailure('invoke');
    throw error;
  } finally {
    try {
      emitMetric({
        name: 'DRSInvokeDurationMs', value: Date.now() - startedAt, unit: 'Milliseconds',
      }, metricsOpts);
    } catch { /* best-effort */ }
  }
  const body = unwrapDrsBody(parsed);

  const shipSummary = body?.ship_summary ?? {};
  const { verdict } = shipSummary;
  const errorCategory = shipSummary.error_category;

  if (verdict !== 'ship') {
    log?.info?.('[drs-generation] non-ship verdict', {
      siteId: request.siteId, market: request.market, verdict, errorCategory,
    });
    // `held` is a legitimate fail-OPEN business outcome — terminal for the job, but
    // NOT a failure to page on. No failure metric; the reason is only logged.
    if (verdict === 'held') {
      throw new DrsGenerationTerminalError(
        `DRS generation held prompts for market ${request.market}`,
        { verdict, errorCategory, code: GENERATION_ERROR_CODE.HELD },
      );
    }
    // A retryable `gate_error` is transient (retried) — not a terminal failure yet,
    // so it does not increment the paging metric either.
    if (verdict === 'gate_error' && errorCategory === 'retryable') {
      throw retryableJobError(`DRS generation gate_error (retryable) for market ${request.market}`);
    }
    // Everything else here is a genuine terminal failure: a terminal `gate_error`
    // or an unexpected/malformed verdict. This DOES page.
    emitFailure(`verdict:${verdict ?? 'unknown'}`);
    const code = verdict === 'gate_error'
      ? GENERATION_ERROR_CODE.GATE_ERROR
      : GENERATION_ERROR_CODE.TERMINAL;
    throw new DrsGenerationTerminalError(
      `DRS generation did not ship (verdict=${verdict}, error_category=${errorCategory ?? 'none'})`,
      { verdict, errorCategory, code },
    );
  }

  const prompts = Array.isArray(body?.prompts) ? body.prompts : [];
  return {
    prompts,
    languageEvidence: Array.isArray(body?.language_evidence) ? body.language_evidence : undefined,
    shipSummary: { verdict, error_category: errorCategory },
  };
}
