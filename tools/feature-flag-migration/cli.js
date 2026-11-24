#!/usr/bin/env node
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
import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import {
  discoverInventory, isId, MigrationError, requireThat, validateLedger,
} from './ledger.js';
import { exportWave, isDecimal } from './export.js';
import { candidateSummary, reconciliationFailure } from './reconcile.js';
import { normalizeCommandResult, snapshotReportReference } from './receipts.js';
import { preapplyDryRun } from './dry-run.js';
import { applyPreparedIntent } from './apply.js';
import { verifyAppliedIntent } from './verify.js';

const EXTENSIONS = ['dry-run', 'apply', 'verify'];

function migrationCommandOptions(name) {
  if (name === 'dry-run') {
    return {
      'input-ref': { type: 'string' }, 'record-id': { type: 'string', multiple: true },
    };
  }
  if (name === 'apply') {
    return {
      'intent-ref': { type: 'string' },
      'root-ref': { type: 'string' },
      reason: { type: 'string' },
      resume: { type: 'boolean' },
    };
  }
  return { 'intent-ref': { type: 'string' }, 'apply-ref': { type: 'string' } };
}

/** Only an opaque triple is accepted here, never a path, URL, token or payload. */
function commandReference(value) {
  requireThat(
    typeof value === 'string' && Buffer.byteLength(value) <= 512,
    'INVALID_INPUT',
    'cli',
  );
  try {
    return snapshotReportReference(JSON.parse(value));
  } catch {
    throw new MigrationError('cli', 'INVALID_INPUT');
  }
}

/**
 * Explicit existing commands seam. Construction/import performs no I/O, login,
 * credential discovery or registration. runCli remains UNBOUND by default.
 * @param {{context: import('./dry-run.js').PreparedContext,
 * management: import('./apply.js').ApplyManagement,
 * journalBytes:number,batchRows?:number}} bindings
 */
export function createMigrationCommands(bindings) {
  requireThat(bindings?.context && bindings.management, 'BINDING_UNAVAILABLE', 'cli');
  return EXTENSIONS.map((name) => ({
    name,
    async execute({ argv, signal }) {
      let parsed;
      try {
        parsed = parseArgs({
          args: argv,
          allowPositionals: false,
          tokens: true,
          options: migrationCommandOptions(name),
        });
      } catch {
        throw new MigrationError('cli', 'INVALID_INPUT');
      }
      const seen = new Set();
      for (const token of parsed.tokens) {
        if (token.kind === 'option') {
          requireThat(token.name === 'record-id' || !seen.has(token.name), 'INVALID_INPUT', 'cli');
          seen.add(token.name);
        }
      }
      const { values } = parsed;
      if (name === 'dry-run') {
        requireThat(isId(values['input-ref']) && Array.isArray(values['record-id'])
          && values['record-id'].length > 0 && values['record-id'].length <= 32
          && values['record-id'].every(isId), 'INVALID_INPUT', 'cli');
        return preapplyDryRun(
          values['input-ref'],
          values['record-id'],
          bindings.context,
          bindings.management,
          { signal },
        );
      }
      const intent = commandReference(values['intent-ref']);
      if (name === 'apply') {
        requireThat(typeof values.reason === 'string', 'INVALID_INPUT', 'cli');
        return applyPreparedIntent(intent, bindings.context, bindings.management, {
          mode: values.resume ? 'resume' : 'apply',
          reason: values.reason,
          journalBytes: bindings.journalBytes,
          ...(bindings.batchRows === undefined ? {} : { batchRows: bindings.batchRows }),
          ...(values['root-ref'] !== undefined
            ? { rootCheckpointRef: commandReference(values['root-ref']) } : {}),
          signal,
        });
      }
      return verifyAppliedIntent(
        intent,
        commandReference(values['apply-ref']),
        bindings.context,
        bindings.management,
        { signal },
      );
    },
  }));
}

export async function readLedger(path, openLedger = open) {
  // eslint-disable-next-line no-bitwise -- Native fs.open combines standard mode flags.
  const file = await openLedger(path, constants.O_RDONLY | constants.O_NONBLOCK);

  try {
    const limit = 1048576;

    const info = await file.stat();

    requireThat(info.isFile(), 'INVALID_INPUT', 'cli');

    requireThat(info.size <= limit, 'BYTE_LIMIT', 'cli');

    // stat is only an early refusal: the opened regular file can still grow.
    // One fixed buffer and a single overflow byte bound actual reads/allocation.

    const bytes = Buffer.alloc(limit + 1);

    let length = 0;

    while (length < bytes.length) {
      // eslint-disable-next-line no-await-in-loop -- Advance the file offset and bound serially.
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);

      if (bytesRead === 0) {
        break;
      }

      length += bytesRead;

      requireThat(length <= limit, 'BYTE_LIMIT', 'cli');
    }

    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
  } finally {
    await file.close();
  }
}

/**
 * The single entrypoint for owned commands and 9642's three finite extensions.
 * No environment probing, plugin path loading, default credential or live client.
 */
export async function runCli(argv, dependencies = {}) {
  const output = dependencies.output || ((v) => process.stdout.write(`${JSON.stringify(v)}\n`));

  try {
    const extensions = new Map();

    for (const extension of dependencies.commands || []) {
      requireThat(EXTENSIONS.includes(extension.name) && !extensions.has(extension.name)
        && typeof extension.execute === 'function', 'INVALID_INPUT', 'cli');

      extensions.set(extension.name, extension.execute);
    }

    const extension = extensions.get(argv[0]);

    if (extension) {
      // 9642 owns its own command arguments, not a second CLI or dynamic loader.

      const result = await extension({
        argv: argv.slice(1),
        ledger: dependencies.ledger,
        artifactStore: dependencies.artifactStore,
        signal: dependencies.signal,
      });

      if (result && Object.hasOwn(result, 'status')) {
        const normalized = normalizeCommandResult(result);
        output({ stage: 'cli', ...normalized });
        return normalized.status === 'complete' ? 0 : 1;
      }

      // Preserve the legacy count projection, including ignored private fields.
      requireThat(result && isDecimal(result.count), 'INVALID_RESPONSE', 'cli');

      output({ stage: 'cli', code: 'COMPLETE', count: result.count });

      return 0;
    }

    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        ledger: { type: 'string' }, 'wave-ref': { type: 'string' }, 'input-ref': { type: 'string' },
      },
    });

    const [command, subcommand] = positionals;

    let summary;

    if (command === 'ledger' && subcommand === 'reconcile' && positionals.length === 2) {
      requireThat(
        isId(values['input-ref']) && !values.ledger && !values['wave-ref'],
        'INVALID_INPUT',
        'cli',
      );
      requireThat(typeof dependencies.reconcile === 'function', 'BINDING_UNAVAILABLE', 'ledger');
      summary = candidateSummary(await dependencies.reconcile(
        values['input-ref'],
        { signal: dependencies.signal },
      ));
    } else if (command === 'ledger' && subcommand === 'validate' && positionals.length === 2) {
      requireThat(
        typeof values.ledger === 'string' && !values['wave-ref'] && !values['input-ref'],
        'INVALID_INPUT',
        'cli',
      );

      const index = validateLedger(await (dependencies.loadLedger || readLedger)(values.ledger));

      summary = { stage: 'ledger', code: 'VALID', count: String(index.records.length) };
    } else
      if (command === 'inventory' && positionals.length === 1) {
        requireThat(Object.keys(values).length === 0, 'INVALID_INPUT', 'cli');

        requireThat(
          dependencies.namesSource?.listDistinctNames && dependencies.inventoryInputs,
          'BINDING_UNAVAILABLE',
          'inventory',
        );

        let stored;

        try {
          stored = await dependencies.namesSource.listDistinctNames({
            environment: dependencies.inventoryInputs.environment, signal: dependencies.signal,
          });
        } catch {
          throw new MigrationError('inventory', 'SOURCE_UNAVAILABLE');
        }

        const inventory = await discoverInventory({
          ...dependencies.inventoryInputs,
          inputs: { ...dependencies.inventoryInputs.inputs, stored },
        });

        summary = {
          stage: 'inventory',
          code: inventory.status === 'complete' ? 'COMPLETE' : 'INCOMPLETE',
          names: inventory.names.map(({ product, flagName }) => ({ product, flagName })),
        };
      } else
        if (command === 'export' && positionals.length === 1) {
          requireThat(
            isId(values['wave-ref']) && !values.ledger && !values['input-ref'],
            'INVALID_INPUT',
            'cli',
          );

          if (typeof dependencies.exportApprovedWave === 'function') {
            const candidate = candidateSummary(await dependencies.exportApprovedWave(
              values['wave-ref'],
              { signal: dependencies.signal },
            ));
            requireThat(candidate.manifest, 'INVALID_RESPONSE', 'export');
            summary = { ...candidate, stage: 'export', code: 'VALIDATED' };
          } else {
            requireThat(
              typeof dependencies.loadWave === 'function',
              'BINDING_UNAVAILABLE',
              'export',
            );

            const wave = await dependencies.loadWave(values['wave-ref']);

            const manifest = await exportWave({
              wave,
              writerSource: dependencies.writerSource,
              artifactStore: dependencies.artifactStore,
              resourceLookup: dependencies.resourceLookup,
              resourceInspector: dependencies.resourceInspector,
              signal: dependencies.signal,
            });

            summary = { stage: 'export', code: 'VALIDATED', manifest };
          }
        } else {
          throw new MigrationError('cli', 'COMMAND_UNAVAILABLE');
        }

    output(summary);

    return 0;
  } catch (error) {
    output(reconciliationFailure(error));

    return 1;
  }
}

// Importing the module never starts an operation. Unbound export/inventory refuse.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCli(process.argv.slice(2));
}
