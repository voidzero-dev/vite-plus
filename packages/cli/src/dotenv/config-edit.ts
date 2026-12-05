// Text edits of a Vite config object that keep the style of the file: its
// quotes, indentation, semicolons, and whether an object spans lines.

import type { Node, ObjectExpression } from '@oxc-project/types';

import { parseSource, propertyName } from '../migration/ast-utils.ts';

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && 'type' in value && 'start' in value;
}

/** Visit `node` and every node below it, parents before children. */
export function walk(
  node: Node,
  enter: (node: Node, parent: Node | undefined) => void,
  parent?: Node,
): void {
  enter(node, parent);
  for (const value of Object.values(node)) {
    const children: Array<unknown> = Array.isArray(value) ? value : [value];
    for (const child of children) {
      if (isNode(child)) {
        walk(child, enter, node);
      }
    }
  }
}

// Expressions that wrap a config object without changing it.
const TRANSPARENT_PARENTS = new Set([
  'ParenthesizedExpression',
  'TSSatisfiesExpression',
  'TSAsExpression',
]);

/** The nearest ancestor that does not just wrap its child, starting at `node`. */
function unwrapParents(node: Node | undefined, parents: ReadonlyMap<Node, Node>): Node | undefined {
  let current = node;
  while (current !== undefined && TRANSPARENT_PARENTS.has(current.type)) {
    current = parents.get(current);
  }
  return current;
}

function isDefineConfigCall(node: Node | undefined): boolean {
  return (
    node?.type === 'CallExpression' &&
    node.callee.type === 'Identifier' &&
    node.callee.name === 'defineConfig'
  );
}

const FUNCTIONS = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'FunctionDeclaration']);

/**
 * Whether `object` is a Vite config: the argument of `defineConfig(...)`, the
 * default export, or the object that a `defineConfig` callback returns.
 */
function isConfigObject(object: ObjectExpression, parents: ReadonlyMap<Node, Node>): boolean {
  let parent = unwrapParents(parents.get(object), parents);
  if (parent?.type === 'ExportDefaultDeclaration' || isDefineConfigCall(parent)) {
    return true;
  }
  // A callback returns the object from its body, or an arrow function as its expression body.
  if (parent?.type === 'ReturnStatement') {
    while (parent !== undefined && !FUNCTIONS.has(parent.type)) {
      parent = parents.get(parent);
    }
  } else if (parent?.type !== 'ArrowFunctionExpression') {
    return false;
  }
  return (
    (parent?.type === 'ArrowFunctionExpression' || parent?.type === 'FunctionExpression') &&
    isDefineConfigCall(unwrapParents(parents.get(parent), parents))
  );
}

/** The Vite config object literals in `source`, in source order. */
export function configObjects(file: string, source: string): Array<ObjectExpression> {
  const { program } = parseSource(file, source);
  // `walk` enters a node before its children, so the ancestors of a node are
  // in `parents` when it is checked.
  const parents = new Map<Node, Node>();
  const objects: Array<ObjectExpression> = [];
  walk(program, (node, parent) => {
    if (parent) {
      parents.set(node, parent);
    }
    if (node.type === 'ObjectExpression' && isConfigObject(node, parents)) {
      objects.push(node);
    }
  });
  return objects;
}

/** The values of the `key` properties of `objects`. */
export function propertyValues(objects: ReadonlyArray<ObjectExpression>, key: string): Array<Node> {
  return objects.flatMap((object) =>
    object.properties.flatMap((property) =>
      property.type === 'Property' && propertyName(property.key) === key ? [property.value] : [],
    ),
  );
}

/** The indentation of the line that contains `offset`. */
export function lineIndent(source: string, offset: number): string {
  const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
  return /^[ \t]*/.exec(source.slice(lineStart))?.[0] ?? '';
}

/**
 * `source` with `property`, such as `fmt: { ... }`, added as the first
 * property of `object`, on its own line when the object spans lines.
 */
export function insertFirstProperty(
  source: string,
  object: ObjectExpression,
  property: string,
): string {
  const [first] = object.properties;
  if (first === undefined) {
    return `${source.slice(0, object.start)}{ ${property} }${source.slice(object.end)}`;
  }
  const multiline = source.slice(object.start, first.start).includes('\n');
  const separator = multiline ? `\n${lineIndent(source, first.start)}` : ' ';
  return `${source.slice(0, first.start)}${property},${separator}${source.slice(first.start)}`;
}

/** `value` as a string literal, in the quote style of the imports in `source`. */
export function stringLiteral(source: string, value: string): string {
  const quote = /\bfrom\s+"/.test(source) && !/\bfrom\s+'/.test(source) ? '"' : "'";
  return `${quote}${value}${quote}`;
}

/**
 * `source` with `key: value` added to its one Vite config object, or
 * `undefined` when the config already has `key`, or has no single config
 * object literal to edit.
 */
export function addConfigProperty(
  file: string,
  source: string,
  key: string,
  value: string,
): string | undefined {
  const objects = configObjects(file, source);
  if (objects.length !== 1 || propertyValues(objects, key).length > 0) {
    return undefined;
  }
  return insertFirstProperty(source, objects[0], `${key}: ${value}`);
}
