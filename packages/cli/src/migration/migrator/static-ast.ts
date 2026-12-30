import fs from 'node:fs';
import path from 'node:path';

import { analyzeMigrationSource } from '../../../binding/index.js';
import type { JsonValue } from '../../utils/json-value.ts';
import { isObjectValue, parseJsonValue } from '../../utils/json-value.ts';
import type { JsonObject } from '../../utils/json.ts';
import { isDynamicShellPath, safeRealpath } from './shared.ts';

export const MAX_STATIC_STRING_LENGTH = 8192;

interface ViteConfigTask {
  name: string | undefined;
  command: string;
  cwd: string | undefined;
}

export function unwrapStaticExpression(node: JsonValue | undefined): JsonValue | undefined {
  let current = node;
  while (
    isObjectValue(current) &&
    (current.type === 'TSAsExpression' ||
      current.type === 'TSSatisfiesExpression' ||
      current.type === 'TSNonNullExpression' ||
      current.type === 'TSTypeAssertion' ||
      current.type === 'ParenthesizedExpression')
  ) {
    current = current.expression;
  }
  return current;
}

export function getTemplateQuasiText(quasi: JsonValue | undefined): string | undefined {
  if (!isObjectValue(quasi) || !isObjectValue(quasi.value)) {
    return undefined;
  }
  if (typeof quasi.value.cooked === 'string') {
    return quasi.value.cooked;
  }
  if (typeof quasi.value.raw === 'string') {
    return quasi.value.raw;
  }
  return undefined;
}

export function getStaticStringValue(
  node: JsonValue | undefined,
  stringBindings?: ReadonlyMap<string, string>,
): string | undefined {
  const current = unwrapStaticExpression(node);
  if (!isObjectValue(current)) {
    return undefined;
  }
  if (current.type === 'Literal' && typeof current.value === 'string') {
    return current.value;
  }
  if (current.type === 'Identifier' && typeof current.name === 'string') {
    return stringBindings?.get(current.name);
  }
  if (current.type === 'BinaryExpression' && current.operator === '+') {
    const left = getStaticStringValue(current.left, stringBindings);
    if (left === undefined) {
      return undefined;
    }
    const right = getStaticStringValue(current.right, stringBindings);
    if (right === undefined || left.length + right.length > MAX_STATIC_STRING_LENGTH) {
      return undefined;
    }
    return left + right;
  }
  if (
    current.type === 'TemplateLiteral' &&
    Array.isArray(current.quasis) &&
    Array.isArray(current.expressions) &&
    current.quasis.length === current.expressions.length + 1
  ) {
    let result = '';
    for (let i = 0; i < current.quasis.length; i++) {
      const quasiText = getTemplateQuasiText(current.quasis[i]);
      if (quasiText === undefined) {
        return undefined;
      }
      result += quasiText;
      if (i < current.expressions.length) {
        const exprText = getStaticStringValue(current.expressions[i], stringBindings);
        if (exprText === undefined) {
          return undefined;
        }
        result += exprText;
      }
      if (result.length > MAX_STATIC_STRING_LENGTH) {
        return undefined;
      }
    }
    return result;
  }
  return undefined;
}

function getStaticCommandValue(
  node: JsonValue | undefined,
  stringBindings: ReadonlyMap<string, string>,
): string | undefined {
  const direct = getStaticStringValue(node, stringBindings);
  if (direct !== undefined) {
    return direct;
  }
  const unwrapped = unwrapStaticExpression(node);
  if (
    !isObjectValue(unwrapped) ||
    unwrapped.type !== 'ArrayExpression' ||
    !Array.isArray(unwrapped.elements)
  ) {
    return undefined;
  }
  const parts: Array<string> = [];
  for (const element of unwrapped.elements) {
    const value = getStaticStringValue(element, stringBindings);
    if (value === undefined) {
      return undefined;
    }
    parts.push(value);
  }
  return parts.length > 0 ? parts.join(' && ') : undefined;
}

export function getStaticPropertyKeyName(prop: JsonObject): string | undefined {
  if (prop.computed === true || !isObjectValue(prop.key)) {
    return undefined;
  }
  if (prop.key.type === 'Identifier' && typeof prop.key.name === 'string') {
    return prop.key.name;
  }
  if (prop.key.type === 'Literal' && typeof prop.key.value === 'string') {
    return prop.key.value;
  }
  return undefined;
}

function findObjectPropValue(obj: JsonObject, key: string): JsonValue | undefined {
  if (!Array.isArray(obj.properties)) {
    return undefined;
  }
  for (let i = obj.properties.length - 1; i >= 0; i--) {
    const prop = obj.properties[i];
    if (isObjectValue(prop) && prop.type === 'Property' && getStaticPropertyKeyName(prop) === key) {
      return prop.value;
    }
  }
  return undefined;
}

function collectPatternIdentifierNames(node: JsonValue | undefined, target: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectPatternIdentifierNames(item, target);
    }
    return;
  }
  if (!isObjectValue(node)) {
    return;
  }
  switch (node.type) {
    case 'Identifier': {
      if (typeof node.name === 'string') {
        target.add(node.name);
      }
      return;
    }
    case 'AssignmentPattern': {
      collectPatternIdentifierNames(node.left, target);
      return;
    }
    case 'RestElement': {
      collectPatternIdentifierNames(node.argument, target);
      return;
    }
    case 'ArrayPattern': {
      collectPatternIdentifierNames(node.elements, target);
      return;
    }
    case 'ObjectPattern': {
      if (Array.isArray(node.properties)) {
        for (const prop of node.properties) {
          if (!isObjectValue(prop)) {
            continue;
          }
          if (prop.type === 'RestElement') {
            collectPatternIdentifierNames(prop.argument, target);
          } else if (prop.type === 'Property') {
            collectPatternIdentifierNames(prop.value, target);
          }
        }
      }
      return;
    }
    default:
      return;
  }
}

interface StaticAstBindings {
  stringBindings: Map<string, string>;
  /** Objects by the name of their variable. Two objects with the same name have no value. */
  objectBindings: Map<string, JsonObject | undefined>;
}

export function collectStaticAstBindings(rootNode: JsonValue | undefined): StaticAstBindings {
  const candidates: Array<{ name: string; init: JsonValue }> = [];
  const seenDeclarators = new Set<string>();
  const disqualified = new Set<string>();
  const objectBindings: StaticAstBindings['objectBindings'] = new Map();

  const visit = (node: JsonValue | undefined): void => {
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
      }
      return;
    }
    if (!isObjectValue(node)) {
      return;
    }
    switch (node.type) {
      case 'VariableDeclarator': {
        if (
          isObjectValue(node.id) &&
          node.id.type === 'Identifier' &&
          typeof node.id.name === 'string'
        ) {
          const name = node.id.name;
          const object = unwrapStaticExpression(node.init);
          if (isObjectValue(object) && object.type === 'ObjectExpression') {
            objectBindings.set(name, objectBindings.has(name) ? undefined : object);
          }
          if (seenDeclarators.has(name)) {
            disqualified.add(name);
          } else {
            seenDeclarators.add(name);
            if (node.init !== undefined && node.init !== null) {
              candidates.push({ name, init: node.init });
            } else {
              disqualified.add(name);
            }
          }
        } else {
          collectPatternIdentifierNames(node.id, disqualified);
        }
        visit(node.init);
        return;
      }
      case 'AssignmentExpression': {
        collectPatternIdentifierNames(node.left, disqualified);
        visit(node.left);
        visit(node.right);
        return;
      }
      case 'UpdateExpression': {
        collectPatternIdentifierNames(node.argument, disqualified);
        visit(node.argument);
        return;
      }
      case 'ForInStatement':
      case 'ForOfStatement': {
        collectPatternIdentifierNames(node.left, disqualified);
        visit(node.left);
        visit(node.right);
        visit(node.body);
        return;
      }
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        if (
          isObjectValue(node.id) &&
          node.id.type === 'Identifier' &&
          typeof node.id.name === 'string'
        ) {
          disqualified.add(node.id.name);
        }
        if (Array.isArray(node.params)) {
          for (const param of node.params) {
            collectPatternIdentifierNames(param, disqualified);
            visit(param);
          }
        }
        visit(node.body);
        return;
      }
      case 'CatchClause': {
        collectPatternIdentifierNames(node.param, disqualified);
        visit(node.body);
        return;
      }
      case 'ImportDefaultSpecifier':
      case 'ImportSpecifier':
      case 'ImportNamespaceSpecifier': {
        if (
          isObjectValue(node.local) &&
          node.local.type === 'Identifier' &&
          typeof node.local.name === 'string'
        ) {
          disqualified.add(node.local.name);
        }
        return;
      }
      default: {
        for (const [key, value] of Object.entries(node)) {
          if (
            key === 'type' ||
            key === 'start' ||
            key === 'end' ||
            key === 'loc' ||
            key === 'raw'
          ) {
            continue;
          }
          visit(value);
        }
      }
    }
  };

  visit(rootNode);

  const stringBindings = new Map<string, string>();
  let changed = true;
  let passes = 0;
  while (changed && passes < 8) {
    changed = false;
    passes++;
    for (const candidate of candidates) {
      if (disqualified.has(candidate.name) || stringBindings.has(candidate.name)) {
        continue;
      }
      const value = getStaticStringValue(candidate.init, stringBindings);
      if (value !== undefined) {
        stringBindings.set(candidate.name, value);
        changed = true;
      }
    }
  }
  return { stringBindings, objectBindings };
}

/** The commands in `run.tasks` of a Vite config. `cwd` is `undefined` when it is not static. */
export function readViteConfigTasks(viteConfigPath: string, dir: string): Array<ViteConfigTask> {
  let source: string;
  try {
    source = fs.readFileSync(viteConfigPath, 'utf8');
  } catch {
    return [];
  }
  if (!source.includes('tasks')) {
    return [];
  }
  let astNode: JsonValue | undefined;
  try {
    const analysis = parseJsonValue(analyzeMigrationSource(viteConfigPath, source));
    astNode =
      isObjectValue(analysis) && isObjectValue(analysis.ast) ? analysis.ast.node : undefined;
  } catch {
    return [];
  }

  const baseDir = safeRealpath(dir);
  const { stringBindings, objectBindings } = collectStaticAstBindings(astNode);

  const resolveObjectExpr = (node: JsonValue | undefined): JsonObject | undefined => {
    const unwrapped = unwrapStaticExpression(node);
    if (!isObjectValue(unwrapped)) {
      return undefined;
    }
    if (unwrapped.type === 'ObjectExpression') {
      return unwrapped;
    }
    if (unwrapped.type === 'Identifier' && typeof unwrapped.name === 'string') {
      return objectBindings.get(unwrapped.name);
    }
    return undefined;
  };

  const results: Array<ViteConfigTask> = [];

  const collectTasksFromObject = (tasksObj: JsonObject, visited: Set<JsonObject>): void => {
    if (visited.has(tasksObj) || !Array.isArray(tasksObj.properties)) {
      return;
    }
    visited.add(tasksObj);
    for (const prop of tasksObj.properties) {
      if (!isObjectValue(prop)) {
        continue;
      }
      if (prop.type === 'SpreadElement') {
        const spreadObj = resolveObjectExpr(prop.argument);
        if (spreadObj) {
          collectTasksFromObject(spreadObj, visited);
        }
        continue;
      }
      if (prop.type !== 'Property') {
        continue;
      }
      const name = getStaticPropertyKeyName(prop);
      const directCommand = getStaticCommandValue(prop.value, stringBindings);
      if (directCommand !== undefined) {
        results.push({ name, command: directCommand, cwd: baseDir });
        continue;
      }
      const taskObj = resolveObjectExpr(prop.value);
      if (!taskObj) {
        continue;
      }
      const command = getStaticCommandValue(
        findObjectPropValue(taskObj, 'command'),
        stringBindings,
      );
      if (command === undefined) {
        continue;
      }
      const cwdProp = findObjectPropValue(taskObj, 'cwd');
      let taskCwd: string | undefined = baseDir;
      if (cwdProp !== undefined) {
        const cwdUnwrapped = unwrapStaticExpression(cwdProp);
        const isExplicitNullish =
          isObjectValue(cwdUnwrapped) &&
          ((cwdUnwrapped.type === 'Identifier' && cwdUnwrapped.name === 'undefined') ||
            (cwdUnwrapped.type === 'Literal' && cwdUnwrapped.value === null));
        if (!isExplicitNullish) {
          const cwdStr = getStaticStringValue(cwdUnwrapped, stringBindings);
          if (cwdStr === undefined) {
            taskCwd = undefined;
          } else {
            const trimmed = cwdStr.trim();
            if (trimmed.length === 0) {
              taskCwd = baseDir;
            } else if (trimmed.startsWith('~') || isDynamicShellPath(trimmed)) {
              taskCwd = undefined;
            } else {
              taskCwd = path.resolve(baseDir, trimmed.replaceAll('\\', '/'));
            }
          }
        }
      }
      results.push({ name, command, cwd: taskCwd });
    }
  };

  const visit = (node: JsonValue | undefined): void => {
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
      }
      return;
    }
    if (!isObjectValue(node)) {
      return;
    }
    if (node.type === 'ObjectExpression') {
      const runObj = resolveObjectExpr(findObjectPropValue(node, 'run'));
      const tasksObj = runObj ? resolveObjectExpr(findObjectPropValue(runObj, 'tasks')) : undefined;
      if (tasksObj) {
        collectTasksFromObject(tasksObj, new Set());
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'raw') {
        continue;
      }
      visit(value);
    }
  };

  visit(astNode);
  return results;
}
