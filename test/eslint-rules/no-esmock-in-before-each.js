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

import path from 'node:path';

const ESMOCK_CALL_METHODS = new Set(['p', 'partial', 's', 'strict', 'strictest']);

const MESSAGE = 'Do not call esmock() from beforeEach: it reloads the module graph for every '
  + 'test. Load the module in before(), then reset injected stubs/state in beforeEach. If the '
  + 'test truly requires fresh module-scoped state, add an exact, reasoned entry to '
  + 'ESMOCK_FRESH_MODULE_ALLOWLIST.';

function repoRelative(rootDir, filename) {
  return path.relative(rootDir, filename).split(path.sep).join('/');
}

function targetFor(sourceCode, call) {
  const [target] = call.arguments;
  if (target?.type === 'Literal' && typeof target.value === 'string') {
    return target.value;
  }
  if (target?.type === 'TemplateLiteral' && target.expressions.length === 0) {
    return target.quasis[0].value.cooked;
  }
  return target ? sourceCode.getText(target) : '<missing target>';
}

function containingFunction(sourceCode, node) {
  return sourceCode.getAncestors(node).findLast((ancestor) => [
    'ArrowFunctionExpression',
    'FunctionExpression',
    'FunctionDeclaration',
  ].includes(ancestor.type));
}

function contains(outer, inner) {
  return outer.range[0] <= inner.range[0] && outer.range[1] >= inner.range[1];
}

function variableForIdentifier(sourceCode, identifier) {
  let scope = sourceCode.getScope(identifier);
  while (scope) {
    const variable = scope.set.get(identifier.name);
    if (variable) {
      return variable;
    }
    scope = scope.upper;
  }
  return undefined;
}

function unwrap(node) {
  let current = node;
  while (['AwaitExpression', 'ChainExpression'].includes(current?.type)) {
    current = current.type === 'AwaitExpression' ? current.argument : current.expression;
  }
  return current;
}

function keyName(key, computed) {
  if (!computed && key.type === 'Identifier') {
    return key.name;
  }
  if (key.type === 'Literal') {
    return key.value;
  }
  return undefined;
}

function propertyName(node) {
  return keyName(node.property, node.computed);
}

function objectProperty(object, name, sourceCode, seen) {
  const value = unwrap(object);
  if (name === undefined || !value || seen.has(value)) {
    return undefined;
  }
  seen.add(value);

  if (value.type === 'ObjectExpression') {
    const property = value.properties.find((candidate) => candidate.type === 'Property'
      && candidate.kind === 'init'
      && keyName(candidate.key, candidate.computed) === name);
    return property?.value;
  }

  if (value.type === 'Identifier') {
    const variable = variableForIdentifier(sourceCode, value);
    for (const definition of variable?.defs || []) {
      if (definition.node.type === 'VariableDeclarator'
        && definition.node.id.type === 'Identifier') {
        return objectProperty(definition.node.init, name, sourceCode, seen);
      }
    }
  }
  return undefined;
}

function destructuredProperty(definition) {
  if (definition.node.type !== 'VariableDeclarator'
    || definition.node.id.type !== 'ObjectPattern') {
    return undefined;
  }
  return definition.node.id.properties.find((property) => property.type === 'Property'
    && property.value === definition.name);
}

function isImportBinding(definition, source, specifierType, importedName) {
  if (definition.type !== 'ImportBinding'
    || definition.parent?.source?.value !== source
    || definition.node.type !== specifierType) {
    return false;
  }
  return importedName === undefined || definition.node.imported?.name === importedName;
}

function isEsmockNamespace(node, sourceCode, seen = new Set()) {
  const value = unwrap(node);
  if (!value || seen.has(value)) {
    return false;
  }
  seen.add(value);

  if (value.type === 'ImportExpression') {
    return value.source.type === 'Literal' && value.source.value === 'esmock';
  }
  if (value.type !== 'Identifier') {
    return false;
  }

  const variable = variableForIdentifier(sourceCode, value);
  return (variable?.defs || []).some((definition) => {
    if (isImportBinding(definition, 'esmock', 'ImportNamespaceSpecifier')) {
      return true;
    }
    return definition.node.type === 'VariableDeclarator'
      && definition.node.id.type === 'Identifier'
      && isEsmockNamespace(definition.node.init, sourceCode, seen);
  });
}

function isEsmockCallable(node, sourceCode, seen = new Set()) {
  const value = unwrap(node);
  if (!value || seen.has(value)) {
    return false;
  }
  seen.add(value);

  if (value.type === 'MemberExpression') {
    const name = propertyName(value);
    if (name === 'default' && isEsmockNamespace(value.object, sourceCode)) {
      return true;
    }
    if (ESMOCK_CALL_METHODS.has(name)
      && isEsmockCallable(value.object, sourceCode, new Set(seen))) {
      return true;
    }
    const member = objectProperty(value.object, name, sourceCode, new Set());
    return member ? isEsmockCallable(member, sourceCode, seen) : false;
  }
  if (value.type !== 'Identifier') {
    return false;
  }

  const variable = variableForIdentifier(sourceCode, value);
  return (variable?.defs || []).some((definition) => {
    if (isImportBinding(definition, 'esmock', 'ImportDefaultSpecifier')
      || isImportBinding(definition, 'esmock', 'ImportSpecifier', 'default')) {
      return true;
    }
    if (definition.node.type !== 'VariableDeclarator') {
      return false;
    }
    if (definition.node.id.type === 'Identifier') {
      return isEsmockCallable(definition.node.init, sourceCode, seen);
    }
    const property = destructuredProperty(definition);
    const name = property && keyName(property.key, property.computed);
    if (name === 'default' && isEsmockNamespace(definition.node.init, sourceCode)) {
      return true;
    }
    const member = name && objectProperty(
      definition.node.init,
      name,
      sourceCode,
      new Set(),
    );
    return member ? isEsmockCallable(member, sourceCode, seen) : false;
  });
}

function isBeforeEachCallable(node, sourceCode, seen = new Set()) {
  const value = unwrap(node);
  if (!value || seen.has(value)) {
    return false;
  }
  seen.add(value);

  if (value.type === 'MemberExpression') {
    const name = propertyName(value);
    const member = objectProperty(value.object, name, sourceCode, new Set());
    return member ? isBeforeEachCallable(member, sourceCode, seen) : false;
  }
  if (value.type !== 'Identifier') {
    return false;
  }

  const variable = variableForIdentifier(sourceCode, value);
  if (!variable || variable.defs.length === 0) {
    return value.name === 'beforeEach';
  }
  return variable.defs.some((definition) => {
    if (isImportBinding(definition, 'mocha', 'ImportSpecifier', 'beforeEach')) {
      return true;
    }
    return definition.node.type === 'VariableDeclarator'
      && definition.node.id.type === 'Identifier'
      && isBeforeEachCallable(definition.node.init, sourceCode, seen);
  });
}

function functionForIdentifier(sourceCode, identifier) {
  const variable = variableForIdentifier(sourceCode, identifier);
  for (const definition of variable?.defs || []) {
    if (definition.node.type === 'FunctionDeclaration') {
      return definition.node;
    }
    if (definition.node.type === 'VariableDeclarator' && [
      'ArrowFunctionExpression',
      'FunctionExpression',
    ].includes(definition.node.init?.type)) {
      return definition.node.init;
    }
  }
  return undefined;
}

export default {
  meta: {
    type: 'problem',
    docs: {
      description: 'Prevent repeated module-graph reloads from Mocha beforeEach hooks',
    },
    schema: [{
      type: 'object',
      properties: {
        legacyBaseline: {
          type: 'array',
          items: {
            type: 'object',
            required: ['file', 'target', 'count'],
            properties: {
              file: { type: 'string' },
              target: { type: 'string' },
              count: { type: 'integer', minimum: 1 },
            },
            additionalProperties: false,
          },
        },
        freshModuleAllowlist: {
          type: 'array',
          items: {
            type: 'object',
            required: ['file', 'target', 'count', 'reason'],
            properties: {
              file: { type: 'string' },
              target: { type: 'string' },
              count: { type: 'integer', minimum: 1 },
              reason: { type: 'string', minLength: 1 },
            },
            additionalProperties: false,
          },
        },
        rootDir: { type: 'string', minLength: 1 },
      },
      additionalProperties: false,
    }],
    messages: {
      unexpected: `${MESSAGE} Target: {{target}}`,
      stale: 'Remove stale {{kind}} entry for {{target}} in {{file}}; the guarded call no longer exists.',
    },
  },

  create(context) {
    const { sourceCode } = context;
    const options = context.options[0] || {};
    const filename = repoRelative(options.rootDir || context.cwd, context.filename);
    const acceptedEntries = [
      ...(options.legacyBaseline || []).map((entry) => ({ ...entry, kind: 'legacy baseline' })),
      ...(options.freshModuleAllowlist || []).map((entry) => ({ ...entry, kind: 'fresh-module allowlist' })),
    ].filter((entry) => entry.file === filename);
    const acceptedCounts = new Map(acceptedEntries.map((entry) => [entry.target, entry.count]));
    const hookFunctions = new Set();
    const hookFunctionReferences = new Set();
    const callsByFunction = new Map();
    const esmockCalls = [];

    return {
      CallExpression(node) {
        const owner = containingFunction(sourceCode, node);
        if (owner && node.callee.type === 'Identifier') {
          const calls = callsByFunction.get(owner) || new Set();
          calls.add(node.callee);
          callsByFunction.set(owner, calls);
        }

        if (isBeforeEachCallable(node.callee, sourceCode)) {
          node.arguments.forEach((argument) => {
            if (['ArrowFunctionExpression', 'FunctionExpression'].includes(argument.type)) {
              hookFunctions.add(argument);
            } else if (argument.type === 'Identifier') {
              hookFunctionReferences.add(argument);
            }
          });
        }

        if (isEsmockCallable(node.callee, sourceCode)) {
          esmockCalls.push({
            node,
            target: targetFor(sourceCode, node),
            owner,
          });
        }
      },

      'Program:exit': function (program) {
        hookFunctionReferences.forEach((identifier) => {
          const fn = functionForIdentifier(sourceCode, identifier);
          if (fn) {
            hookFunctions.add(fn);
          }
        });

        const reachableHooks = new Set(hookFunctions);
        const pending = [...hookFunctions];
        while (pending.length > 0) {
          const fn = pending.pop();
          (callsByFunction.get(fn) || []).forEach((identifier) => {
            const called = functionForIdentifier(sourceCode, identifier);
            if (called && !reachableHooks.has(called)) {
              reachableHooks.add(called);
              pending.push(called);
            }
          });
        }

        const guardedCalls = esmockCalls.filter(({ node, owner }) => owner && (
          [...hookFunctions].some((hook) => hook === owner || contains(hook, node))
          || reachableHooks.has(owner)
        ));
        const seenCounts = new Map();

        guardedCalls.forEach(({ node, target }) => {
          const seen = (seenCounts.get(target) || 0) + 1;
          seenCounts.set(target, seen);
          if (seen > (acceptedCounts.get(target) || 0)) {
            context.report({ node, messageId: 'unexpected', data: { target } });
          }
        });

        acceptedEntries.forEach(({ target, count, kind }) => {
          if ((seenCounts.get(target) || 0) < count) {
            context.report({
              node: program,
              messageId: 'stale',
              data: { target, file: filename, kind },
            });
          }
        });
      },
    };
  },
};
