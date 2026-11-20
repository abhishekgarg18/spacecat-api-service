/*
 * Copyright 2023 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import {
  isNonEmptyArray,
  isNonEmptyObject,
  isValidUrl,
  isValidUUID,
} from '@adobe-aem-sites/spacecat-shared-utils';
import TierClient from '@adobe-aem-sites/spacecat-shared-tier-client';
import { Config, Entitlement } from '@adobe-aem-sites/spacecat-shared-data-access';

import BaseCommand from './base.js';

import {
  extractURLFromSlackInput,
  getSlackErrorCategory,
  parseCSV,
  postErrorMessage,
  postSiteNotFoundMessage,
} from '../../../utils/slack/base.js';

import { isOffsiteAuditType, triggerAuditForSite } from '../../utils.js';
import { isRetiredAudit } from '../../retired-audits.js';
import {
  INSIGHTS_GENERATION,
  INSIGHTS_VERTICALS,
} from '../insights-verticals.js';
import {
  resolveBrandExecutionTarget,
  resolveLegacyOffsiteExecutionTarget,
} from '../../brand-execution-target.js';
import {
  getBrandTargetErrorDiagnostic,
  getBrandTargetErrorLogLevel,
  isBrandTargetError,
} from '../../brand-target-error.js';
import { BRAND_CLAIMS_AUDIT_TYPE } from '../../brand-claims-scheduling.js';
import {
  normalizeOffsiteGenerationData,
  OFFSITE_BRIEF_AUDITS,
  OFFSITE_PLAYBOOKS,
  offsiteGenerationQueuedMessage,
  OffsiteGenerationOptionsError,
} from '../../offsite-generation-options.js';

const PHRASES = ['run audit'];
const LHS_MOBILE = 'lhs-mobile';
const PRERENDER = 'prerender';
const INSIGHTS_PREPARATION = 'insights-report-preparation';
const INSIGHTS_AUDITS = [INSIGHTS_PREPARATION, INSIGHTS_GENERATION];
const INSIGHTS_FALLBACK_HANDLER = {
  enabledByDefault: false,
  productCodes: [Entitlement.PRODUCT_CODES.ASO],
};

// Accepts `vertical:<key>` (keyword format, passed as JSON) or a bare `<key>` (positional).
function parseInsightsVertical(auditData) {
  if (!auditData) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(auditData);
    if (parsed !== null && typeof parsed === 'object') {
      return typeof parsed.vertical === 'string' ? parsed.vertical : undefined;
    }
    return auditData.trim();
  } catch {
    return auditData.trim();
  }
}

// Structured logging taxonomy constants (05-logging.md, "Structured logging taxonomy").
// `domain` is a fixed marker on every line in this family. `audit` maps this command's
// own audit-type strings to the short taxonomy values used across the doc/runbooks and
// by spacecat-audit-worker's own AUDIT enum (offsite-logging.js) — match those exactly.
const OFFSITE_DOMAIN = 'offsite';
const OFFSITE_AUDIT_LOG_TYPE = {
  'offsite-brand-presence': 'brand-presence',
  'cited-analysis': 'cited',
  'reddit-analysis': 'reddit',
  'youtube-analysis': 'youtube',
  'wikipedia-analysis': 'wikipedia',
  'offsite-linkedin-analysis': 'linkedin',
};
// Falls back to the raw auditType if a new offsite type is ever added to
// OFFSITE_AUDIT_TYPES (utils.js) without a matching entry here, so a missing mapping
// shows up as e.g. `audit=some-new-analysis` in the log line instead of `audit=undefined`.
const toOffsiteAuditLogType = (auditType) => OFFSITE_AUDIT_LOG_TYPE[auditType] ?? auditType;

/**
 * Builds the success message for `audit_orchestration_spacecat_request_dispatched`.
 * `offsite-brand-presence` uses its own wording to match the message
 * `spacecat-jobs-dispatcher` emits for the same event/audit type.
 * @param {string} auditType - The resolved offsite audit type.
 * @returns {string} The message text.
 */
const getQueuedOffsiteMessage = (auditType) => (auditType === 'offsite-brand-presence'
  ? 'Queued offsite-brand-presence for site'
  : 'Queued offsite analysis for site');

/**
 * Strips control characters (including DEL) from externally-influenced error text
 * (e.g. an SQS/AWS SDK error's `.name`/`.message`) before it goes into a structured log
 * line, replacing each with a single space. Mirrors the narrow sanitization rule from
 * spacecat-audit-worker's offsite-logging.js `sanitizeForLog` — this only guards against
 * control-character injection into the log line, not a full port of that logger.
 * @param {*} value - The raw value to sanitize.
 * @returns {string} The sanitized string.
 */
function sanitizeErrorText(value) {
  // A non-Error throw can leave .name/.message absent; emit an empty field rather than "null".
  if (value == null) {
    return '';
  }
  let out = '';
  for (const ch of String(value)) {
    const code = ch.codePointAt(0);
    out += (code < 0x20 || code === 0x7f) ? ' ' : ch;
  }
  return out;
}

/**
 * Renders a single `key=value` structured-log field for externally-influenced error text,
 * quoting (and escaping embedded double quotes) whenever the sanitized value contains
 * whitespace, `"`, or `=` — otherwise a raw AWS error message would break the field
 * boundary of the line it's appended to. Mirrors offsite-logging.js's `renderField`.
 * @param {string} key - The field name.
 * @param {*} value - The raw value.
 * @returns {string} The rendered `key=value` (or `key="value"`) field.
 */
function renderErrorField(key, value) {
  const str = sanitizeErrorText(value);
  return /[\s"=]/.test(str) ? `${key}="${str.replace(/"/g, "'")}"` : `${key}=${str}`;
}
const PRERENDER_MODES = {
  ALL: 'all',
  AI_ONLY: 'ai-only',
  AI_ONLY_CURRENT: 'ai-only-current',
  AI_ONLY_MISSING: 'ai-only-missing',
};
const ALL_AUDITS = [
  'apex',
  'cwv',
  'lhs-mobile',
  'lhs-desktop',
  '404',
  'sitemap',
  'canonical',
  'broken-internal-links',
  'llm-error-pages',
  'experimentation-opportunities',
  'meta-tags',
  'product-metatags',
  'commerce-product-enrichments',
  'structured-data',
  'forms-opportunities',
  'alt-text',
  'prerender',
  'summarization',
  'faqs',
  'related-urls',
  'money-pages',
  'semantic-value-visibility',
];

/**
 * Parses keyword arguments from command input.
 * Supports formats like "audit:geo-brand-presence", "audit: geo-brand-presence",
 * "date-start:2025-09-07", "source:google-ai-overviews"
 * Handles Slack-formatted URLs like <http://example.com|example.com>
 * @param {string[]} args - The command arguments
 * @returns {Object} Parsed arguments with keywords and remaining positional args
 */
const parseKeywordArguments = (args) => {
  const keywords = {};
  const positionalArgs = [];

  args.forEach((arg) => {
    // Check if this is any type of URL (focused on HTTP/HTTPS only)
    const isAnyUrl = arg && (
      arg.startsWith('<http')
      || arg.startsWith('http://')
      || arg.startsWith('https://')
    );

    if (arg && /^[a-zA-Z][\w-]*:/.test(arg) && !isAnyUrl) {
      const [key, ...valueParts] = arg.split(':');
      const value = valueParts.join(':').trim(); // Handle cases where value contains colons and trim whitespace
      keywords[key] = value;
    } else {
      positionalArgs.push(arg);
    }
  });

  return { keywords, positionalArgs };
};

/**
 * Reads the brand ID for a brand-claims run. Accepts the keyword form
 * (`brandId:UUID`, which arrives as JSON) and the positional form (a bare UUID).
 * @param {string|undefined} auditData - Raw audit data from the command.
 * @returns {{brandId: string|undefined, data: object}}
 */
const parseBrandClaimsAuditData = (auditData) => {
  const raw = auditData?.trim();
  if (isValidUUID(raw)) {
    return { brandId: raw.toLowerCase(), data: {} };
  }
  let data = {};
  try {
    const parsed = raw ? JSON.parse(raw) : {};
    data = isNonEmptyObject(parsed) && !Array.isArray(parsed) ? parsed : {};
  } catch {
    data = {};
  }
  const { brandId } = data;
  return {
    brandId: isValidUUID(brandId) ? brandId.toLowerCase() : undefined,
    data,
  };
};

/**
 * Factory function to create the RunAuditCommand object.
 *
 * @param {Object} context - The context object.
 * @returns {RunAuditCommand} The RunAuditCommand object.
 * @constructor
 */
function RunAuditCommand(context) {
  const baseCommand = BaseCommand({
    id: 'run-audit',
    name: 'Run Audit',
    description: 'Run audit for a previously added site. Supports both positional and keyword arguments. Runs lhs-mobile by default if no audit type is specified. Use `audit:all` to run all audits. For prerender: `mode:all` runs full audit for NEW/FIXED suggestions; `mode:ai-only` runs AI-only for NEW/FIXED; `mode:ai-only-current` runs AI-only for current-tab suggestions only (NEW, not covered/deployed); `mode:ai-only-missing` runs AI-only for NEW/FIXED suggestions missing an AI summary. For cited/reddit/youtube/linkedin and offsite-brand-presence: output:v2 (default, briefs) or output:v1 (strategic recommendations); see help for v2 ceilings and playbooks.',
    phrases: PHRASES,
    usageText: `${PHRASES[0]} {site} [auditType] [auditData] OR {site} audit:{auditType} [brandId:UUID (required for brand-claims; optional for offsite-brand-presence)] [mode:all|ai-only|ai-only-current|ai-only-missing] [key:value ...]\nFor insights-report-preparation, queues a run without changing audit enablement.\nFor insights-report-generation, vertical:{${INSIGHTS_VERTICALS.join('|')}} is optional. Without it, a picker (including AI auto-detect) is shown. The chosen vertical is saved in the site config and a run is queued without changing audit enablement.\nKeyword keys start with an ASCII letter and contain only letters, digits, underscores or hyphens; dotted or digit-prefixed keys are positional.\nCited, Reddit, YouTube, LinkedIn and offsite-brand-presence: output:v2 (default, actionable briefs) or output:v1 (strategic recommendations). V2 only: maxRecommendations:1-10 (default 5), maxBriefsPerRecommendation:1-8 (default 8), playbooks:comma-separated-labels. V1 ignores these controls. Omit playbooks to consider all supported evidence-eligible work; ceilings are not quotas. Examples: {site} audit:cited-analysis (v2 by default); {site} audit:cited-analysis output:v1; {site} audit:reddit-analysis playbooks:produce-text; {site} audit:youtube-analysis maxRecommendations:3 playbooks:produce-text,produce-video. Supported playbooks: ${OFFSITE_PLAYBOOKS.join(', ')}`,
  });

  const { dataAccess, log } = context;
  const { Configuration, Site } = dataAccess;

  const postOffsiteErrorMessage = async (say, error, auditType, siteId) => {
    try {
      await postErrorMessage(say, error);
    } catch (replyError) {
      const errorCategory = getSlackErrorCategory(replyError);
      log.error(`Failed to report offsite audit error domain=${OFFSITE_DOMAIN} audit=${toOffsiteAuditLogType(auditType)} event=audit_orchestration_slack_reply outcome=failure siteId=${siteId} reason=slack_reply_failed errorCategory=${errorCategory}`);
    }
  };

  const buildEffectiveData = (baseData, mode) => {
    if (mode !== PRERENDER_MODES.ALL
      && mode !== PRERENDER_MODES.AI_ONLY
      && mode !== PRERENDER_MODES.AI_ONLY_CURRENT
      && mode !== PRERENDER_MODES.AI_ONLY_MISSING) {
      return baseData;
    }
    return JSON.stringify({
      ...(baseData ? JSON.parse(baseData) : {}),
      mode,
    });
  };

  const parsePrerenderUrlsFromCsv = async (files, botToken, say) => {
    if (files.length > 1) {
      await say(':warning: Please provide only one CSV file.');
      return null;
    }

    const file = files[0];
    if (!file.name.endsWith('.csv')) {
      await say(':warning: Please provide a CSV file.');
      return null;
    }

    const csvData = await parseCSV(file, botToken, 1);
    const urls = csvData
      .map((row) => row[0])
      .filter((url) => isValidUrl(url));

    if (urls.length === 0) {
      await say(':warning: No valid URLs found in the CSV file.');
      return null;
    }

    return urls;
  };

  /**
   * Runs Brand Claims for one site and one brand. The brand must be active, in the
   * site's organization and primary for the site. The brand ID is stamped in both
   * the audit context and the data, which is where the audit worker reads it.
   */
  const runBrandClaimsAuditForSite = async (site, auditData, slackContext) => {
    const { say } = slackContext;
    const { brandId, data } = parseBrandClaimsAuditData(auditData);
    if (!brandId) {
      await say(`:warning: \`${BRAND_CLAIMS_AUDIT_TYPE}\` needs a site and a brand ID (UUID). Use \`${PHRASES[0]} {site} audit:${BRAND_CLAIMS_AUDIT_TYPE} brandId:{brandId}\` or \`${PHRASES[0]} {site} ${BRAND_CLAIMS_AUDIT_TYPE} {brandId}\`.`);
      return;
    }
    let target;
    try {
      target = await resolveBrandExecutionTarget(context, site, { brandId });
    } catch (error) {
      if (!isBrandTargetError(error)) {
        throw error;
      }
      log[getBrandTargetErrorLogLevel(error)](`run-audit: ${BRAND_CLAIMS_AUDIT_TYPE} target rejected siteId=${site.getId()} brandId=${brandId} reason=${error.code}${getBrandTargetErrorDiagnostic(error)}`);
      await postErrorMessage(say, error);
      return;
    }
    await triggerAuditForSite(
      site,
      BRAND_CLAIMS_AUDIT_TYPE,
      JSON.stringify({ ...data, brandId: target.brandId }),
      slackContext,
      context,
      { brandId: target.brandId },
    );
  };

  /**
   * Runs an audit for the given site.
   * @param {string} baseURL - The base URL of the site.
   * @param {string} auditType - The type of audit to run.
   * @param {undefined|string} auditData - Extra data to pass to the audit.
   * @param {object} slackContext - The Slack context object.
   * @returns {Promise} A promise that resolves when the operation is complete.
   */
  const runAuditForSite = async (baseURL, auditType, auditData, slackContext) => {
    const { say } = slackContext;

    if (isRetiredAudit(auditType)) {
      await say(`:x: Audit \`${auditType}\` has been retired from SpaceCat. Check Mystique (https://m.adobe.io/) for the new version of the audit.`);
      return;
    }

    try {
      const site = await Site.findByBaseURL(baseURL);
      const configuration = await Configuration.findLatest();

      if (!isNonEmptyObject(site)) {
        if (isOffsiteAuditType(auditType)) {
          // Nothing was owed here — an operator's manual command hitting a site that doesn't
          // exist is an expected business-logic outcome, not a system fault. `warn` keeps it
          // visible for dashboards without paging; error stays reserved for outcome=failure
          // (see the SQS dispatch failure below, which genuinely loses completed work).
          log.warn(`No site found with base URL domain=${OFFSITE_DOMAIN} audit=${toOffsiteAuditLogType(auditType)} event=audit_orchestration_start outcome=skip reason=site_not_found`);
        }
        await postSiteNotFoundMessage(say, baseURL);
        return;
      }

      if (auditType === 'all') {
        const auditTypesToRun = ALL_AUDITS;

        await Promise.all(
          auditTypesToRun.map(async (enabledAuditType) => {
            try {
              // Skip audit types explicitly disabled for this site (deny-list).
              if (configuration.isHandlerDisabledForSite(enabledAuditType, site)) {
                log.info(`Skipping audit ${enabledAuditType} for site ${baseURL}: explicitly disabled.`);
                return;
              }
              await triggerAuditForSite(
                site,
                enabledAuditType,
                undefined,
                slackContext,
                context,
              );
            } catch (error) {
              log.error(`Error running audit ${enabledAuditType.id} for site ${baseURL}`, error);
              await postErrorMessage(say, error);
            }
          }),
        );
      } else {
        const configuredHandler = configuration.getHandlers()?.[auditType];
        // Insights audits are not registered in Configuration yet; this Slack command admits them
        // under ASO entitlement. Other entry points do not apply this fallback.
        const useInsightsFallback = !configuredHandler && INSIGHTS_AUDITS.includes(auditType);
        if (useInsightsFallback) {
          log.warn(`No Configuration handler for '${auditType}'; using the ASO fallback.`);
        }
        const handler = configuredHandler ?? (useInsightsFallback
          ? INSIGHTS_FALLBACK_HANDLER
          : undefined);
        // Exit early with error if handler has no product codes configured
        if (!isNonEmptyArray(handler?.productCodes)) {
          await say(`:x: Will not audit site '${baseURL}' because no product codes are configured for audit type '${auditType}'.`);
          return;
        }

        // Check site enrollment for all product codes. We check `siteEnrollment`
        // (not `entitlement`) for parity with the audit worker's downstream gate
        // (see audit-utils#checkProductCodeEntitlements). Org-level entitlement
        // alone is insufficient — the specific site must be enrolled.
        const entitlementChecks = await Promise.all(
          handler.productCodes.map(async (productCode) => {
            try {
              const tierClient = await TierClient.createForSite(context, site, productCode);
              const tierResult = await tierClient.checkValidEntitlement();
              return tierResult.siteEnrollment || false;
            } catch (error) {
              context.log.error(`Failed to check entitlement for product code ${productCode}:`, error);
              return false;
            }
          }),
        );

        // Block audit if site has no enrollment for any of the product codes
        if (!entitlementChecks.some((hasEnrollment) => hasEnrollment)) {
          if (isOffsiteAuditType(auditType)) {
            // Expected business-logic outcome (a site simply isn't entitled), not a system
            // fault — see the site_not_found warn above for the same reasoning.
            log.warn(`Site not entitled for this audit type domain=${OFFSITE_DOMAIN} audit=${toOffsiteAuditLogType(auditType)} event=audit_orchestration_start outcome=skip siteId=${site.getId()} reason=not_entitled`);
          }
          await say(`:x: Will not audit site '${baseURL}' because site is not entitled for this audit.`);
          return;
        }

        if (INSIGHTS_AUDITS.includes(auditType)) {
          const isGeneration = auditType === INSIGHTS_GENERATION;
          const label = isGeneration ? 'Insights generation' : 'Insights preparation';
          const vertical = isGeneration ? parseInsightsVertical(auditData) : undefined;
          if (isGeneration && vertical && !INSIGHTS_VERTICALS.includes(vertical)) {
            await say(`:x: Unknown industry vertical \`${vertical}\`. Use one of: ${INSIGHTS_VERTICALS.join(', ')}, or omit it to choose from a list.`);
            return;
          }
          if (configuration.isHandlerDisabledForSite(auditType, site)) {
            await say(`:x: Audit \`${auditType}\` is explicitly disabled for site \`${baseURL}\`. Re-enable it via the audit configuration before running on-demand.`);
            return;
          }
          if (!isNonEmptyObject(context.env) || !context.env.AUDIT_JOBS_QUEUE_URL) {
            throw new Error(`AUDIT_JOBS_QUEUE_URL is required to run ${label}.`);
          }
          if (isGeneration && !vertical) {
            // Customers don't know the vertical keys, so offer a picker (with LLM auto-detect).
            const { client, channelId, threadTs } = slackContext;
            await client.chat.postMessage({
              channel: channelId,
              thread_ts: threadTs,
              text: `Choose the industry vertical for ${baseURL}`,
              blocks: [
                {
                  type: 'section',
                  text: { type: 'mrkdwn', text: `*Insights generation*\n\nSite: \`${baseURL}\`` },
                },
                {
                  type: 'actions',
                  elements: [{
                    type: 'button',
                    text: { type: 'plain_text', text: 'Choose industry vertical' },
                    style: 'primary',
                    action_id: 'open_insights_vertical_modal',
                    value: JSON.stringify({ siteId: site.getId(), channelId, threadTs }),
                  }],
                },
              ],
            });
            return;
          }
          if (isGeneration) {
            const siteConfig = site.getConfig();
            siteConfig.updateIndustryVertical(vertical);
            site.setConfig(Config.toDynamoItem(siteConfig));
            await site.save();
          }
          // Enablement is intentionally not changed; only the explicit deny-list is honoured.
          const data = isGeneration ? undefined : auditData;
          await triggerAuditForSite(site, auditType, data, slackContext, context);
          await say(isGeneration
            ? `:white_check_mark: Insights generation queued for '${baseURL}' with vertical \`${vertical}\`, saved in the site config.`
            : `:white_check_mark: Insights preparation queued for '${baseURL}'.`);
          return;
        }

        // Block audit if the handler is explicitly disabled for this site (deny-list).
        if (configuration.isHandlerDisabledForSite(auditType, site)) {
          if (isOffsiteAuditType(auditType)) {
            // Expected business-logic outcome (an admin explicitly disabled this handler for
            // this site), not a system fault — see the site_not_found warn above.
            log.warn(`Handler disabled for this site domain=${OFFSITE_DOMAIN} audit=${toOffsiteAuditLogType(auditType)} event=audit_orchestration_start outcome=skip siteId=${site.getId()} reason=handler_disabled`);
          }
          await say(`:x: Audit \`${auditType}\` is explicitly disabled for site \`${baseURL}\`. Re-enable it via the audit configuration before running on-demand.`);
          return;
        }

        if (isOffsiteAuditType(auditType)) {
          try {
            let executionTarget = auditType === 'offsite-brand-presence'
              ? await resolveLegacyOffsiteExecutionTarget(context, site, auditData)
              : undefined;
            let generationData;
            let effectiveData = auditData;
            if (OFFSITE_BRIEF_AUDITS.includes(auditType)) {
              generationData = normalizeOffsiteGenerationData(
                auditType,
                executionTarget ? executionTarget.data : auditData,
              );
              effectiveData = JSON.stringify(generationData);
              if (executionTarget) {
                executionTarget = { ...executionTarget, data: generationData };
              }
            } else if (auditType === 'wikipedia-analysis' && auditData !== undefined) {
              normalizeOffsiteGenerationData(auditType, auditData);
            }
            await triggerAuditForSite(
              site,
              auditType,
              effectiveData,
              slackContext,
              context,
              {},
              executionTarget,
            );
            log.info(`${getQueuedOffsiteMessage(auditType)} domain=${OFFSITE_DOMAIN} audit=${toOffsiteAuditLogType(auditType)} event=audit_orchestration_spacecat_request_dispatched outcome=success peer=spacecat-audit-worker direction=outbound siteId=${site.getId()}`);
            if (OFFSITE_BRIEF_AUDITS.includes(auditType)) {
              log.info(`Offsite generation options resolved domain=${OFFSITE_DOMAIN} audit=${toOffsiteAuditLogType(auditType)} event=audit_orchestration_generation_options_resolved outcome=success siteId=${site.getId()} output=${generationData.output} maxRecommendations=${generationData.maxRecommendations ?? 'not_applicable'} maxBriefsPerRecommendation=${generationData.maxBriefsPerRecommendation ?? 'not_applicable'} playbooks=${generationData.playbooks?.join(',') ?? (generationData.output === 'v2' ? 'all_eligible' : 'not_applicable')}`);
              try {
                await say(offsiteGenerationQueuedMessage(auditType, baseURL, generationData));
              } catch (replyError) {
                const errorCategory = getSlackErrorCategory(replyError);
                log.error(`Failed to confirm queued offsite audit domain=${OFFSITE_DOMAIN} audit=${toOffsiteAuditLogType(auditType)} event=audit_orchestration_slack_reply outcome=failure siteId=${site.getId()} reason=slack_reply_failed errorCategory=${errorCategory}`);
              }
            }
          } catch (error) {
            if (error instanceof OffsiteGenerationOptionsError) {
              log.warn(`Invalid offsite generation controls domain=${OFFSITE_DOMAIN} audit=${toOffsiteAuditLogType(auditType)} event=audit_orchestration_start outcome=skip siteId=${site.getId()} reason=invalid_generation_options`);
              await postOffsiteErrorMessage(say, error, auditType, site.getId());
              return;
            }
            if (isBrandTargetError(error)) {
              const level = error.retryable ? 'error' : 'warn';
              const outcome = error.retryable ? 'failure' : 'skip';
              const diagnostic = getBrandTargetErrorDiagnostic(error);
              log[level](`Brand target rejected domain=${OFFSITE_DOMAIN} audit=${toOffsiteAuditLogType(auditType)} event=audit_orchestration_start outcome=${outcome} siteId=${site.getId()} reason=${error.code}${diagnostic}`);
              await postOffsiteErrorMessage(say, error, auditType, site.getId());
              return;
            }
            // Own this failure fully here (structured log + user-facing reply) rather than
            // re-throwing into the generic outer catch below, which would log a second,
            // unstructured "Error running audit..." line for the same single SQS failure
            // (catch-log-throw) and inflate error counts for on-call triage.
            log.error(`Failed to queue offsite analysis for site domain=${OFFSITE_DOMAIN} audit=${toOffsiteAuditLogType(auditType)} event=audit_orchestration_spacecat_request_dispatched outcome=failure peer=spacecat-audit-worker direction=outbound siteId=${site.getId()} reason=sqs_send_failed ${renderErrorField('errorName', error.name)} ${renderErrorField('errorMessage', error.message)}`);
            await postOffsiteErrorMessage(say, error, auditType, site.getId());
          }
        } else if (auditType === BRAND_CLAIMS_AUDIT_TYPE) {
          await runBrandClaimsAuditForSite(site, auditData, slackContext);
        } else {
          await triggerAuditForSite(
            site,
            auditType,
            auditData,
            slackContext,
            context,
          );
        }
      }
    } catch (error) {
      log.error(`Error running audit ${auditType} for site ${baseURL}`, error);
      await postErrorMessage(say, error);
    }
  };

  const runPrerenderAuditForUrls = async (baseURL, auditType, auditData, urls, slackContext) => {
    const { say } = slackContext;

    try {
      const site = await Site.findByBaseURL(baseURL);
      const configuration = await Configuration.findLatest();

      if (!isNonEmptyObject(site)) {
        await postSiteNotFoundMessage(say, baseURL);
        return;
      }

      const handler = configuration.getHandlers()?.[auditType];
      if (!isNonEmptyArray(handler?.productCodes)) {
        await say(`:x: Will not audit site '${baseURL}' because no product codes are configured for audit type '${auditType}'.`);
        return;
      }

      // Check site enrollment for all product codes (see runAuditForSite for rationale
      // on using `siteEnrollment` instead of `entitlement`).
      const entitlementChecks = await Promise.all(
        handler.productCodes.map(async (productCode) => {
          try {
            const tierClient = await TierClient.createForSite(context, site, productCode);
            const tierResult = await tierClient.checkValidEntitlement();
            return tierResult.siteEnrollment || false;
          } catch (error) {
            context.log.error(`Failed to check entitlement for product code ${productCode}:`, error);
            return false;
          }
        }),
      );

      if (!entitlementChecks.some((hasEnrollment) => hasEnrollment)) {
        await say(`:x: Will not audit site '${baseURL}' because site is not entitled for this audit.`);
        return;
      }

      // Block audit if the handler is explicitly disabled for this site (deny-list).
      if (configuration.isHandlerDisabledForSite(auditType, site)) {
        await say(`:x: Audit \`${auditType}\` is explicitly disabled for site \`${baseURL}\`. Re-enable it via the audit configuration before running on-demand.`);
        return;
      }

      await triggerAuditForSite(
        site,
        auditType,
        auditData,
        slackContext,
        context,
        { urls },
      );
      await say(`:white_check_mark: ${auditType} audit queued for ${urls.length} URLs.`);
    } catch (error) {
      log.error(`Error running audit ${auditType} for site ${baseURL}`, error);
      await postErrorMessage(say, error);
    }
  };

  /**
   * Validates input, fetches the site
   * and triggers a new audit for the given site
   *
   * @param {string[]} args - The arguments provided to the command ([site]).
   * @param {Object} slackContext - The Slack context object.
   * @param {Function} slackContext.say - The Slack say function.
   * @returns {Promise} A promise that resolves when the operation is complete.
   */
  const handleExecution = async (args, slackContext) => {
    const { say, files, botToken } = slackContext;
    let generationAuditType;

    try {
      const hasFiles = isNonEmptyArray(files);
      const isPositionalOffsite = isOffsiteAuditType(args[1])
        || (hasFiles && isOffsiteAuditType(args[0]));
      // JSON string contents must not become keyword arguments after Slack tokenization.
      const { keywords, positionalArgs } = isPositionalOffsite
        ? { keywords: {}, positionalArgs: args }
        : parseKeywordArguments(args);

      // Determine if we're using keyword format or positional format
      const isKeywordFormat = Object.keys(keywords).length > 0;

      let baseURLInputArg;
      let auditTypeInputArg;
      let auditDataInputArg;

      if (isKeywordFormat) {
        // New keyword format: site audit:type date-start:value source:value
        [baseURLInputArg] = positionalArgs;
        auditTypeInputArg = keywords.audit;

        // Build audit data from remaining keywords (excluding 'audit').
        // 'mode' is also excluded here ONLY for prerender — prerender does its own
        // suggestion selection/batching on the API side (see PRERENDER_MODES /
        // buildEffectiveData below) and re-injects a normalized `mode` value itself.
        // Other audit types (e.g. toc's mode:ai-only, LLMO-6167) have no API-side
        // selection logic of their own — mode must pass through untouched so the
        // audit-worker can act on it directly.
        const auditDataKeywords = { ...keywords };
        delete auditDataKeywords.audit;
        if (auditTypeInputArg === PRERENDER) {
          delete auditDataKeywords.mode;
        }

        auditDataInputArg = Object.keys(auditDataKeywords).length > 0
          ? JSON.stringify(auditDataKeywords)
          : undefined;
      } else {
        // Old positional format: site auditType auditData
        [baseURLInputArg, auditTypeInputArg, auditDataInputArg] = positionalArgs;
        if (isOffsiteAuditType(auditTypeInputArg) && positionalArgs.length > 3) {
          auditDataInputArg = positionalArgs.slice(2).join(' ');
        }
      }

      if (isOffsiteAuditType(auditTypeInputArg)) {
        // Inputs are unvalidated here: render them once as escaped fields, not in a raw prefix.
        // isOffsiteAuditType already restricts auditTypeInputArg to a fixed whitelist.
        log.info(
          `run-audit: domain=${OFFSITE_DOMAIN} audit=${toOffsiteAuditLogType(auditTypeInputArg)} `
          + `event=audit_orchestration_start outcome=start auditType=${auditTypeInputArg} `
          + `${renderErrorField('baseURL', baseURLInputArg)} ${renderErrorField('auditData', auditDataInputArg)}`,
        );
      } else {
        log.info(`run-audit: baseURL="${baseURLInputArg}", auditType="${auditTypeInputArg}", auditData="${auditDataInputArg}"`);
      }

      const baseURL = extractURLFromSlackInput(baseURLInputArg);
      const hasValidBaseURL = isValidUrl(baseURL);

      if (!hasValidBaseURL && !hasFiles) {
        await say(baseCommand.usage());
        return;
      }

      const auditType = auditTypeInputArg || LHS_MOBILE;
      if (isOffsiteAuditType(auditType)) {
        generationAuditType = auditType;
      }
      const meaningfulPositionalArgs = positionalArgs.filter((arg) => arg?.trim());
      if (isKeywordFormat && OFFSITE_BRIEF_AUDITS.includes(auditType)
        && ((hasValidBaseURL && meaningfulPositionalArgs.length > 1)
          || (!hasValidBaseURL && hasFiles && meaningfulPositionalArgs.length > 0))) {
        throw new OffsiteGenerationOptionsError('Unexpected offsite command arguments. Use comma-separated playbooks without spaces (playbooks:produce-text,produce-video), or positional JSON for spaced values.');
      }
      const prerenderMode = keywords.mode;

      const hasPrerenderMode = auditType === PRERENDER
        && (prerenderMode === PRERENDER_MODES.ALL
          || prerenderMode === PRERENDER_MODES.AI_ONLY
          || prerenderMode === PRERENDER_MODES.AI_ONLY_CURRENT
          || prerenderMode === PRERENDER_MODES.AI_ONLY_MISSING);
      const isPrerenderCsvRun = hasValidBaseURL
        && hasFiles && auditType === PRERENDER;

      // mode:all or mode:ai-only without CSV → fetch URLs from suggestions
      const isSuggestionRun = hasValidBaseURL
        && !hasFiles && hasPrerenderMode;

      if (hasValidBaseURL && hasFiles && !isPrerenderCsvRun) {
        await say(':warning: Please provide either a baseURL or a CSV file with a list of site URLs.');
        return;
      }

      if (hasValidBaseURL && !hasFiles
        && (OFFSITE_BRIEF_AUDITS.includes(auditType) || auditType === 'wikipedia-analysis')) {
        normalizeOffsiteGenerationData(auditType, auditDataInputArg);
      }

      if (isSuggestionRun) {
        const MODE_LABELS = {
          [PRERENDER_MODES.ALL]: 'all',
          [PRERENDER_MODES.AI_ONLY]: 'AI-only',
          [PRERENDER_MODES.AI_ONLY_CURRENT]: 'AI-only-current',
          [PRERENDER_MODES.AI_ONLY_MISSING]: 'AI-only-missing',
        };
        const modeLabel = MODE_LABELS[prerenderMode];
        const effectiveData = buildEffectiveData(auditDataInputArg, prerenderMode);
        await say(`:adobe-run: Triggering ${PRERENDER} audit for ${baseURL} (${modeLabel} mode).`);
        await runAuditForSite(baseURL, PRERENDER, effectiveData, slackContext);
      } else if (isPrerenderCsvRun) {
        const urls = await parsePrerenderUrlsFromCsv(files, botToken, say);
        if (!urls) {
          return;
        }

        const effectiveData = buildEffectiveData(auditDataInputArg, prerenderMode);
        await say(`:adobe-run: Triggering ${PRERENDER} audit`
          + ` for site ${baseURL} with ${urls.length} URLs.`);
        await runPrerenderAuditForUrls(baseURL, PRERENDER, effectiveData, urls, slackContext);
      } else if (hasFiles) {
        const [, auditTypeInput, auditData] = ['', baseURLInputArg, auditTypeInputArg];
        const offsiteKeywordRun = isKeywordFormat && isOffsiteAuditType(auditTypeInputArg);
        const csvAuditType = offsiteKeywordRun
          ? auditTypeInputArg : auditTypeInput || LHS_MOBILE;
        let csvAuditData = auditData;
        if (offsiteKeywordRun) {
          csvAuditData = auditDataInputArg;
        } else if (isOffsiteAuditType(csvAuditType) && positionalArgs.length > 2) {
          csvAuditData = positionalArgs.slice(1).join(' ');
        }

        if (files.length > 1) {
          await say(':warning: Please provide only one CSV file.');
          return;
        }

        const file = files[0];
        if (!file.name.endsWith('.csv')) {
          await say(':warning: Please provide a CSV file.');
          return;
        }

        if (OFFSITE_BRIEF_AUDITS.includes(csvAuditType) || csvAuditType === 'wikipedia-analysis') {
          generationAuditType = csvAuditType;
          normalizeOffsiteGenerationData(csvAuditType, csvAuditData);
        }

        const csvData = await parseCSV(file, botToken);

        say(`:adobe-run: Triggering ${csvAuditType} audit for ${csvData.length} sites.`);

        await Promise.all(
          csvData.map(async (row) => {
            const [csvBaseURL] = row;
            if (isValidUrl(csvBaseURL)) {
              await runAuditForSite(csvBaseURL, csvAuditType, csvAuditData, slackContext);
            } else {
              await say(`:warning: Invalid URL found in CSV file: ${csvBaseURL}`);
            }
          }),
        );
      } else if (hasValidBaseURL) {
        say(`:adobe-run: Triggering ${auditType} audit for ${baseURL}`);
        await runAuditForSite(baseURL, auditType, auditDataInputArg, slackContext);
      }
    } catch (error) {
      if (error instanceof OffsiteGenerationOptionsError) {
        log.warn(`Invalid offsite generation controls domain=${OFFSITE_DOMAIN} audit=${toOffsiteAuditLogType(generationAuditType)} event=audit_orchestration_start outcome=skip reason=invalid_generation_options`);
      } else {
        log.error(error);
      }
      await postErrorMessage(say, error);
    }
  };

  baseCommand.init(context);

  return {
    ...baseCommand,
    handleExecution,
  };
}

export default RunAuditCommand;
