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

import {
  AUTO_EXTEND_CHANGEABLE_STATUSES,
  isAutoExtendChangeable,
  parseAutoExtendOptions,
  updateAutoExtend,
} from '../../geo-experiment-helper.js';
import { resolveGeoExperiment } from './impact-measurement-helper.js';
import { triggerGeoExperimentExtension } from '../../utils.js';
import BaseCommand from './base.js';
import { extractURLFromSlackInput, postErrorMessage, postSiteNotFoundMessage } from '../../../utils/slack/base.js';

const PHRASES = ['auto-extend'];

const ACTIONS = { ENABLE: 'enable', DISABLE: 'disable' };
const ACTION_VALUES = Object.values(ACTIONS);
const NUMBER_PATTERN = /^\d+$/;

// Splits `{baseURL} {enable|disable} [geoExperimentId] [maxWindows]` (the optional args in either
// order). The action is recognised by value, a bare number is maxWindows, anything else is the
// geo-experiment id. `hasExtraArgs` is set when an argument kind is given more than once, so the
// caller can ask for the usage instead of silently dropping part of a mutating command.
export function parseAutoExtendArgs(args) {
  const [baseURLInput, ...rest] = args;
  const isAction = (arg) => ACTION_VALUES.includes(arg.toLowerCase());
  const actions = rest.filter(isAction);
  const remaining = rest.filter((arg) => !isAction(arg));
  const numbers = remaining.filter((arg) => NUMBER_PATTERN.test(arg));
  const ids = remaining.filter((arg) => !NUMBER_PATTERN.test(arg));
  return {
    baseURLInput,
    action: actions[0]?.toLowerCase(),
    geoExperimentIdInput: ids[0],
    maxWindowsInput: numbers[0],
    hasExtraArgs: actions.length > 1 || numbers.length > 1 || ids.length > 1,
  };
}

// Switches auto-extend on or off for a site's geo-experiment, resolved by domain (most recent) or
// an optional explicit geoExperimentId. Mirrors the HTTP
// POST /sites/:siteId/geo-experiments/:geoExperimentId/auto-extend/{enable,disable} endpoints and
// changes only `metadata.extension`.
export default function AutoExtendCommand(context) {
  const baseCommand = BaseCommand({
    id: 'auto-extend',
    name: 'Auto-extend',
    description: 'Enables or disables auto-extend (extra post-deployment measurement windows) for a site\'s geo-experiment. Enabling a COMPLETED experiment (by geoExperimentId) requests one extension window; enable again after completion to request another, up to 3 extensions in total.',
    phrases: PHRASES,
    usageText: `${PHRASES[0]} {baseURL} {enable|disable} [geoExperimentId] [maxWindows 2-4]`,
  });

  const { dataAccess, log } = context;
  const { Site, GeoExperiment } = dataAccess;

  const handleExecution = async (args, slackContext) => {
    const { say, user } = slackContext;

    try {
      const {
        baseURLInput, action, geoExperimentIdInput, maxWindowsInput, hasExtraArgs,
      } = parseAutoExtendArgs(args);
      const baseURL = extractURLFromSlackInput(baseURLInput);

      if (!baseURL || !action || hasExtraArgs) {
        await say(baseCommand.usage());
        return;
      }

      const enable = action === ACTIONS.ENABLE;
      if (!enable && maxWindowsInput !== undefined) {
        await say(':x: maxWindows only applies to `enable`.');
        return;
      }

      const options = enable && maxWindowsInput !== undefined
        ? parseAutoExtendOptions({ maxWindows: Number(maxWindowsInput) })
        : {};
      if (options.error) {
        await say(`:x: ${options.error}.`);
        return;
      }

      const site = await Site.findByBaseURL(baseURL);
      if (!site) {
        await postSiteNotFoundMessage(say, baseURL);
        return;
      }

      let geoExperiment;
      if (geoExperimentIdInput) {
        const resolved = await resolveGeoExperiment({
          GeoExperiment, site, baseURL, geoExperimentIdInput,
        });
        if (resolved.errorMessage) {
          await say(resolved.errorMessage);
          return;
        }
        ({ geoExperiment } = resolved);
      } else {
        // This command writes, so never guess between several experiments it could change.
        const { data: experiments } = await GeoExperiment.allBySiteId(site.getId());
        if (experiments.length === 0) {
          await say(`:x: No geo-experiments found for '${baseURL}'.`);
          return;
        }
        const changeable = experiments.filter((experiment) => (
          isAutoExtendChangeable(experiment.getStatus())));
        if (changeable.length === 0) {
          await say(`:warning: None of the ${experiments.length} geo-experiment(s) for '${baseURL}' `
            + 'can be changed — auto-extend can only be changed while an experiment is '
            + `${AUTO_EXTEND_CHANGEABLE_STATUSES.map((s) => `'${s}'`).join(' or ')}. To extend a `
            + 'COMPLETED experiment, pass its geoExperimentId.');
          return;
        }
        if (changeable.length > 1) {
          const list = changeable
            .map((experiment) => `• ${experiment.getId()} (phase '${experiment.getPhase()}', status '${experiment.getStatus()}')`)
            .join('\n');
          await say(`:warning: '${baseURL}' has ${changeable.length} experiments auto-extend can `
            + `change. Pass the geoExperimentId:\n${list}`);
          return;
        }
        [geoExperiment] = changeable;
      }

      const geoExperimentId = geoExperiment.getId();
      const phase = geoExperiment.getPhase();

      // One stable identity for the persisted updatedBy, the engine message and the log lines.
      const actor = user ? `slack:${user}` : 'slack-auto-extend';
      const result = await updateAutoExtend(geoExperiment, enable, {
        ...options,
        updatedBy: actor,
      });

      if (result.outcome === 'not_changeable') {
        await say(`:warning: GeoExperiment ${geoExperimentId} for '${baseURL}' is at phase `
          + `'${phase}' / status '${result.status}' — auto-extend can only be changed while the `
          + `experiment is ${AUTO_EXTEND_CHANGEABLE_STATUSES.map((s) => `'${s}'`).join(' or ')}`
          + `${enable ? ', or enabled on a COMPLETED experiment that can still be extended' : ''}.`);
        return;
      }

      if (result.outcome === 'error') {
        await say(`:x: ${result.error}.`);
        return;
      }

      if (result.outcome === 'unchanged') {
        await say(`:information_source: Auto-extend is already ${enable ? 'enabled' : 'disabled'} `
          + `for GeoExperiment ${geoExperimentId} ('${baseURL}'). No change made.`);
        return;
      }

      if (result.outcome === 'reopen_requested') {
        try {
          await triggerGeoExperimentExtension(
            geoExperimentId,
            actor,
            { sqs: context.sqs, env: context.env },
          );
        } catch (sendError) {
          log.error(`[geo-experiment-auto-extend] Saved the extension of COMPLETED GeoExperiment ${geoExperimentId} (siteId: ${site.getId()}) but could not notify the experimentation engine: ${sendError.message}`, sendError);
          await say(`:x: Extension saved for GeoExperiment ${geoExperimentId} ('${baseURL}'), but the `
            + 'experimentation engine could not be notified. Run the command again to retry.');
          return;
        }
        log.info(`[geo-experiment-auto-extend] Requested extension of COMPLETED GeoExperiment ${geoExperimentId} (siteId: ${site.getId()}, baseURL: ${baseURL}, phase: ${phase}, by: ${actor})`);
        await say(`:white_check_mark: Extension requested for COMPLETED GeoExperiment ${geoExperimentId} `
          + `('${baseURL}'). The experimentation engine will reopen it for one more measurement `
          + 'window if its suggestions are still deployed; it stays COMPLETED until then.');
        return;
      }

      const { metadata } = result;
      log.info(`[geo-experiment-auto-extend] ${action}d for GeoExperiment ${geoExperimentId} (siteId: ${site.getId()}, baseURL: ${baseURL}, phase: ${phase}, by: ${actor})`);

      if (enable) {
        const { maxWindows, windowSize } = metadata.extension;
        await say(`:white_check_mark: Auto-extend enabled for GeoExperiment ${geoExperimentId} `
          + `('${baseURL}'): up to ${maxWindows} measurement windows (post-analysis plus `
          + `${maxWindows - 1} extension${maxWindows - 1 === 1 ? '' : 's'}) of ${windowSize} runs `
          + 'per platform. The experimentation engine picks it up at its next window decision.');
        return;
      }

      await say(`:white_check_mark: Auto-extend disabled for GeoExperiment ${geoExperimentId} `
        + `('${baseURL}').${metadata.extension.stopped
          ? ' The running extension will stop and keep the windows already measured.'
          : ''}`);
    } catch (error) {
      log.error(error);
      await postErrorMessage(say, error);
    }
  };

  baseCommand.init(context);

  return {
    ...baseCommand,
    handleExecution,
  };
}
