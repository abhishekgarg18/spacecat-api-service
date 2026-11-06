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

// Existing repeated module loads are technical debt, not examples to copy. Entries are
// exact file/target/count budgets so a new call fails even when it is added to an old file.
// The rule also rejects stale entries: shrink this list whenever a call moves out of beforeEach.
export const ESMOCK_BEFORE_EACH_LEGACY_BASELINE = [
  // Existing main-branch tests added before this guard's rollout (merge reconciliation).
  { file: 'test/ci/e2e-auth-wiring.test.js', target: '../e2e/utils/spacecat-utils.js', count: 1 },
  { file: 'test/ci/e2e-auth-wiring.test.js', target: '../e2e/utils/session-auth.js', count: 1 },
  { file: 'test/ci/e2e-import-cleanup.test.js', target: '../e2e/utils/request-helpers.js', count: 1 },
  { file: 'test/controllers/elements.product-analysis.test.js', target: '../../src/support/org-access.js', count: 1 },
  { file: 'test/controllers/elements.product-analysis.test.js', target: '../../src/controllers/elements.js', count: 1 },
  { file: 'test/controllers/llmo/custom-personas.test.js', target: '../../../src/controllers/llmo/custom-personas.js', count: 2 },
  { file: 'test/controllers/llmo/onboard-site-facs.test.js', target: '../../../src/controllers/llmo/llmo.js', count: 1 },
  { file: 'test/controllers/llmo/prompt-strategy-feedback.test.js', target: '../../../src/controllers/llmo/prompt-strategy-feedback.js', count: 1 },
  { file: 'test/controllers/seo.test.js', target: '../../src/controllers/seo.js', count: 1 },
  { file: 'test/it/shared/tests/csv-import-alert-claims.js', target: '../../../../src/support/serenity/csv-import-alerts.js', count: 1 },
  { file: 'test/support/chatgpt-paid-eligibility.test.js', target: '../../src/support/chatgpt-paid-eligibility.js', count: 1 },
  { file: 'test/support/market-discovery/events-relevance-filter.test.js', target: '../../../src/support/market-discovery/events-relevance-filter.js', count: 1 },
  { file: 'test/support/opportunity-view/sources.test.js', target: 'MODULE', count: 1 },
  { file: 'test/support/persona-request-alert.test.js', target: '../../src/support/persona-request-alert.js', count: 1 },
  { file: 'test/support/seo/workspace-resolver.test.js', target: '../../../src/support/seo/workspace-resolver.js', count: 1 },
  { file: 'test/support/serenity/csv-import-alerts.test.js', target: '../../../src/support/serenity/csv-import-alerts.js', count: 1 },
  { file: 'test/agents/tools/github-org-retriever.test.js', target: '../../../src/agents/org-detector/tools/github-org-retriever.js', count: 1 },
  { file: 'test/controllers/ai-visibility.test.js', target: '../../src/controllers/ai-visibility.js', count: 1 },
  { file: 'test/controllers/consentBanner.test.js', target: '../../src/controllers/consentBanner.js', count: 1 },
  { file: 'test/controllers/ephemeral-run.test.js', target: '../../src/controllers/ephemeral-run.js', count: 1 },
  { file: 'test/controllers/event/abv-onboarding.test.js', target: '../../../src/controllers/event/abv-onboarding.js', count: 1 },
  { file: 'test/controllers/llmo/brand-claims.test.js', target: '../../../src/controllers/llmo/brand-claims.js', count: 2 },
  { file: 'test/controllers/llmo/llmo-mysticat-controller.test.js', target: '../../../src/controllers/llmo/llmo-mysticat-controller.js', count: 1 },
  { file: 'test/controllers/llmo/llmo-source.test.js', target: '../../../src/controllers/llmo/llmo-source.js', count: 1 },
  { file: 'test/controllers/llmo/llmo-url-inspector.test.js', target: '../../../src/controllers/llmo/llmo-url-inspector.js', count: 1 },
  { file: 'test/controllers/llmo/opportunities/llmo-opportunities-controller.test.js', target: '../../../../src/controllers/llmo/opportunities/llmo-opportunities-controller.js', count: 1 },
  { file: 'test/controllers/onboarding.test.js', target: '../../src/controllers/onboarding.js', count: 1 },
  { file: 'test/controllers/organizations.test.js', target: '../../src/controllers/organizations.js', count: 1 },
  { file: 'test/controllers/page-relationships.test.js', target: '../../src/controllers/page-relationships.js', count: 1 },
  { file: 'test/controllers/serenity-market-generation.test.js', target: '../../src/controllers/serenity.js', count: 1 },
  { file: 'test/controllers/suggestions-reviews.test.js', target: '../../src/controllers/suggestions.js', count: 1 },
  { file: 'test/controllers/trial-users.test.js', target: '../../src/controllers/trial-users.js', count: 1 },
  { file: 'test/serenity-prompt-classification/index.test.js', target: '../../src/serenity-prompt-classification/index.js', count: 1 },
  { file: 'test/support/abv-onboarding/completion.test.js', target: '../../../src/support/abv-onboarding/completion.js', count: 1 },
  { file: 'test/support/abv-onboarding/self-invoke.test.js', target: '../../../src/support/abv-onboarding/self-invoke.js', count: 1 },
  { file: 'test/support/access-control-util.test.js', target: '../../src/support/access-control-util.js', count: 1 },
  { file: 'test/support/aem-content-api.test.js', target: '../../src/support/aem-content-api.js', count: 1 },
  { file: 'test/support/api-key-ims-handler.test.js', target: '../../src/support/api-key-ims-handler.js', count: 1 },
  { file: 'test/support/ai-visibility/grpc-transport-per-brand.test.js', target: '../../../src/support/ai-visibility/grpc-transport.js', count: 1 },
  { file: 'test/support/ai-visibility/grpc-transport.test.js', target: '../../../src/support/ai-visibility/grpc-transport.js', count: 1 },
  { file: 'test/support/atomic-strategy-helper.test.js', target: '../../src/support/atomic-strategy-helper.js', count: 1 },
  { file: 'test/support/brand-profile-trigger.test.js', target: '../../src/support/brand-profile-trigger.js', count: 1 },
  { file: 'test/support/cdn-detection.test.js', target: '../../src/support/cdn-detection.js', count: 1 },
  { file: 'test/support/data-access.test.js', target: '../../src/support/data-access.js', count: 2 },
  { file: 'test/support/document-path-resolver.test.js', target: '../../src/support/document-path-resolver.js', count: 1 },
  { file: 'test/support/edge-routing-auth.test.js', target: '../../src/support/edge-routing-auth.js', count: 1 },
  { file: 'test/support/edge-routing-utils.test.js', target: '../../src/support/edge-routing-utils.js', count: 3 },
  { file: 'test/support/facs-composite-resolvers.test.js', target: '../../src/support/facs-composite-resolvers.js', count: 1 },
  { file: 'test/support/lookup-by-url.test.js', target: '../../src/support/lookup-by-url.js', count: 1 },
  { file: 'test/support/onboarding/slack-notifier.test.js', target: '../../../src/support/onboarding/slack-notifier.js', count: 1 },
  { file: 'test/support/onboarding/workspace-provisioning.test.js', target: '../../../src/support/onboarding/workspace-provisioning.js', count: 1 },
  { file: 'test/support/route-scoped-legacy-api-key-handler.test.js', target: '../../src/support/route-scoped-legacy-api-key-handler.js', count: 1 },
  { file: 'test/support/serenity/allocation-metrics.test.js', target: '../../../src/support/serenity/allocation-metrics.js', count: 1 },
  { file: 'test/support/serenity/async-job-runner.test.js', target: '../../../src/support/serenity/async-job-runner.js', count: 1 },
  { file: 'test/support/serenity/async-prompt-gen.test.js', target: '../../../src/support/serenity/async-prompt-gen.js', count: 1 },
  { file: 'test/support/serenity/errors.test.js', target: '../../../src/support/serenity/errors.js', count: 1 },
  { file: 'test/support/serenity/handlers/finalize.test.js', target: 'FINALIZE_PATH', count: 1 },
  { file: 'test/support/serenity/handlers/semrush-market-generation-job.test.js', target: '../../../../src/support/serenity/handlers/semrush-market-generation-job.js', count: 2 },
  { file: 'test/support/serenity/prompt-import.test.js', target: '../../../src/support/serenity/prompt-import.js', count: 1 },
  { file: 'test/support/serenity/quota-alerts.test.js', target: '../../../src/support/serenity/quota-alerts.js', count: 1 },
  { file: 'test/support/serenity/rest-transport-metadata.test.js', target: '../../../src/support/serenity/rest-transport.js', count: 1 },
  { file: 'test/support/serenity/serenity-active.test.js', target: '../../../src/support/serenity/serenity-active.js', count: 5 },
  { file: 'test/support/slack/actions/move-llmo-org.test.js', target: '../../../../src/support/slack/actions/move-llmo-org.js', count: 1 },
  { file: 'test/support/slack/actions/move-plg-site.test.js', target: '../../../../src/support/slack/actions/move-plg-site.js', count: 1 },
  { file: 'test/support/slack/commands/check-impact-measurement.test.js', target: '../../../../src/support/slack/commands/check-impact-measurement.js', count: 1 },
  { file: 'test/support/slack/commands/detect-bot-blocker.test.js', target: '../../../../src/support/slack/commands/detect-bot-blocker.js', count: 1 },
  { file: 'test/support/slack/commands/detect-cdn.test.js', target: '../../../../src/support/slack/commands/detect-cdn.js', count: 1 },
  { file: 'test/support/slack/commands/ensure-preflight.test.js', target: '../../../../src/support/slack/commands/ensure-preflight.js', count: 1 },
  { file: 'test/support/slack/commands/get-experiment.test.js', target: '../../../../src/support/slack/commands/get-experiment.js', count: 1 },
  { file: 'test/support/slack/commands/get-llmo-config-summary.test.js', target: '../../../../src/support/slack/commands/get-llmo-config-summary.js', count: 1 },
  { file: 'test/support/slack/commands/get-llmo-opportunity-usage.test.js', target: '../../../../src/support/slack/commands/get-llmo-opportunity-usage.js', count: 1 },
  { file: 'test/support/slack/commands/get-prompt-usage.test.js', target: '../../../../src/support/slack/commands/get-prompt-usage.js', count: 1 },
  { file: 'test/support/slack/commands/identify-redirects.test.js', target: '../../../../src/support/slack/commands/identify-redirects.js', count: 1 },
  { file: 'test/support/slack/commands/move-plg-site.test.js', target: '../../../../src/support/slack/commands/move-plg-site.js', count: 1 },
  { file: 'test/support/slack/commands/onboard-status-scraping.test.js', target: '../../../../src/support/slack/commands/onboard-status-scraping.js', count: 2 },
  { file: 'test/support/slack/commands/onboard-status.test.js', target: '../../../../src/support/slack/commands/onboard-status.js', count: 2 },
  { file: 'test/support/slack/commands/onboard.test.js', target: '../../../../src/support/slack/commands/onboard.js', count: 1 },
  { file: 'test/support/slack/commands/run-brand-profile.test.js', target: '../../../../src/support/slack/commands/run-brand-profile.js', count: 1 },
  { file: 'test/support/slack/commands/run-global-import.test.js', target: '../../../../src/support/slack/commands/run-global-import.js', count: 1 },
  { file: 'test/support/slack/commands/run-scrape.test.js', target: '../../../../src/support/slack/commands/run-scrape.js', count: 1 },
  { file: 'test/support/slack/commands/set-llmo-country-code-ignore-list.test.js', target: '../../../../src/support/slack/commands/set-llmo-country-code-ignore-list.js', count: 1 },
  { file: 'test/support/slack/commands/toggle-path-suggestions.test.js', target: '../../../../src/support/slack/commands/toggle-path-suggestions.js', count: 1 },
  { file: 'test/support/slack/commands/toggle-site-audit.test.js', target: '../../../../src/support/slack/commands/toggle-site-audit.js', count: 2 },
  { file: 'test/support/slack/commands/toggle-site-import.test.js', target: '../../../../src/support/slack/commands/toggle-site-import.js', count: 1 },
  { file: 'test/support/slack/commands/trigger-impact-measurement.test.js', target: '../../../../src/support/slack/commands/trigger-impact-measurement.js', count: 1 },
  { file: 'test/support/slack/observability-client.test.js', target: '../../../src/support/slack/observability-client.js', count: 1 },
  { file: 'test/support/slack/tier-change-alert.test.js', target: '../../../src/support/slack/tier-change-alert.js', count: 1 },
  { file: 'test/support/utils.test.js', target: '../../src/support/utils.js', count: 3 },
];

// Keep this deliberately small. Every entry needs a module-state reason, not merely fresh stubs.
export const ESMOCK_FRESH_MODULE_ALLOWLIST = [];
