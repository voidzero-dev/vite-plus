// Text edits of a Vite config object that keep the style of the file: its
// quotes, indentation, semicolons, and whether an object spans lines.

import type { ArrayExpression, Node, ObjectExpression, Program, Span } from '@oxc-project/types';

import { isString, memberName, parseSource, propertyName } from '../migration/ast-utils.ts';
import { walk } from '../utils/ast.ts';

// Expressions that wrap a config object without changing it.
const TRANSPARENT_PARENTS = new Set([
  'TSSatisfiesExpression',
  'TSAsExpression',
  'TSNonNullExpression',
]);

/** The nearest ancestor that does not just wrap its child, starting at `node`. */
function unwrapParents(node: Node | undefined, parents: ReadonlyMap<Node, Node>): Node | undefined {
  let current = node;
  while (current !== undefined && TRANSPARENT_PARENTS.has(current.type)) {
    current = parents.get(current);
  }
  return current;
}

const CONFIG_HELPERS = new Set(['defineConfig', 'defineProject']);

/** Whether `name` is a function of `vite-plus`, `vite`, or `vitest/config` that takes a config. */
export function isConfigHelper(name: string | undefined): boolean {
  return name !== undefined && CONFIG_HELPERS.has(name);
}

/** Whether `node` is a call such as `defineConfig(...)` or `vite.defineConfig(...)`. */
function isDefineConfigCall(node: Node | undefined): boolean {
  return (
    node?.type === 'CallExpression' &&
    isConfigHelper(node.callee.type === 'Identifier' ? node.callee.name : memberName(node.callee))
  );
}

/** The node types of functions with a body. */
export const FUNCTIONS: ReadonlySet<string> = new Set([
  'ArrowFunctionExpression',
  'FunctionExpression',
  'FunctionDeclaration',
]);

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

/** The types of the `satisfies` expressions that wrap `object`, without another node between. */
function satisfiesTypesAround(
  object: ObjectExpression,
  parents: ReadonlyMap<Node, Node>,
): Array<Node> {
  const types: Array<Node> = [];
  let current = parents.get(object);
  while (current !== undefined && TRANSPARENT_PARENTS.has(current.type)) {
    if (current.type === 'TSSatisfiesExpression') {
      types.push(current.typeAnnotation);
    }
    current = parents.get(current);
  }
  return types;
}

export interface ConfigSource {
  /** The Vite config object literals, in source order. */
  objects: Array<ObjectExpression>;
  /** The types that the config objects must satisfy, as in `{ ... } satisfies UserConfig`. */
  satisfiesTypes: Array<Node>;
  /** The top-level statements of the file. */
  body: Program['body'];
  /** The comments in the file. */
  comments: ReadonlyArray<Span>;
  /** The quote of the first string literal, or `"`, the formatter default. */
  quote: '"' | "'";
}

/** Parse a Vite config `file` for edits that keep its style. */
export function parseConfig(file: string, source: string): ConfigSource {
  const { program, comments } = parseSource(file, source);
  // `walk` enters a node before its children, so the ancestors of a node are
  // in `parents` when it is checked.
  const parents = new Map<Node, Node>();
  const objects: Array<ObjectExpression> = [];
  const satisfiesTypes: Array<Node> = [];
  let quote: ConfigSource['quote'] | undefined;
  walk(program, (node, parent) => {
    if (parent) {
      parents.set(node, parent);
    }
    if (node.type === 'ObjectExpression' && isConfigObject(node, parents)) {
      objects.push(node);
      satisfiesTypes.push(...satisfiesTypesAround(node, parents));
    }
    if (quote === undefined && isString(node)) {
      const first = source[node.start];
      quote = first === "'" || first === '"' ? first : undefined;
    }
  });
  return { objects, satisfiesTypes, body: program.body, comments, quote: quote ?? '"' };
}

/** The values of the `key` properties of `objects`. */
export function propertyValues(objects: ReadonlyArray<ObjectExpression>, key: string): Array<Node> {
  return objects.flatMap((object) =>
    object.properties.flatMap((property) =>
      property.type === 'Property' && propertyName(property.key) === key ? [property.value] : [],
    ),
  );
}

/** A line break as `source` has them, and the indentation of the line that contains `offset`. */
export function newLineAt(source: string, offset: number): string {
  const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
  const indent = /^[ \t]*/.exec(source.slice(lineStart))?.[0] ?? '';
  return `${source.includes('\r\n') ? '\r\n' : '\n'}${indent}`;
}

/**
 * The end of a comment that follows `offset` on the same line, such as
 * `// build output` after `'dist',`, or `offset` when there is none. Text
 * inserted there stays off that comment.
 */
export function afterTrailingComment(
  source: string,
  offset: number,
  comments: ReadonlyArray<Span>,
): number {
  const comment = comments.find(
    (candidate) =>
      candidate.start >= offset &&
      /^[ \t]*$/.test(source.slice(offset, candidate.start)) &&
      !source.slice(candidate.start, candidate.end).includes('\n'),
  );
  return comment?.end ?? offset;
}

/**
 * `source` with `entry` added as the first entry of the object or array
 * literal `literal`, whose first entry starts at `firstStart`, on its own line
 * when the literal spans lines. The comments above the first entry stay with
 * it.
 */
function insertFirstEntry(
  source: string,
  literal: Span,
  firstStart: number | undefined,
  entry: string,
  comments: ReadonlyArray<Span>,
): string {
  const end = firstStart ?? literal.end - 1;
  const multiline = source.slice(literal.start, end).includes('\n');
  // In a literal that spans lines, a comment on the line of `{` or `[` belongs to that line.
  const leading = comments.find(
    (comment) =>
      comment.start > literal.start &&
      comment.end <= end &&
      (!multiline || source.slice(literal.start, comment.start).includes('\n')),
  );
  const insert = (offset: number, text: string) =>
    `${source.slice(0, offset)}${text}${source.slice(offset)}`;
  // An empty literal gets the entry after `{` or `[`, unless a comment on a
  // line of its own takes the place of the first entry. Objects pad their
  // braces with spaces, and arrays do not.
  if (firstStart === undefined && (leading === undefined || !multiline)) {
    const isObject = source[literal.start] === '{';
    const hasComments = comments.some(
      (comment) => comment.start > literal.start && comment.end < literal.end,
    );
    if (hasComments) {
      const spaced = /\s/.test(source[literal.start + 1] ?? '');
      return insert(literal.start + 1, isObject ? ` ${entry}` : `${entry}${spaced ? '' : ' '}`);
    }
    const [open, close] = isObject ? ['{ ', ' }'] : ['[', ']'];
    return `${source.slice(0, literal.start)}${open}${entry}${close}${source.slice(literal.end)}`;
  }
  const anchor = leading?.start ?? firstStart ?? end;
  const separator = multiline ? newLineAt(source, anchor) : ' ';
  return insert(anchor, `${entry},${separator}`);
}

/**
 * `source` with `property`, such as `fmt: { ... }`, added as the first
 * property of `object`, on its own line when the object spans lines. The
 * comments above the first property stay with it.
 */
export function insertFirstProperty(
  source: string,
  object: ObjectExpression,
  property: string,
  comments: ReadonlyArray<Span>,
): string {
  return insertFirstEntry(source, object, object.properties[0]?.start, property, comments);
}

/**
 * `source` with `element` added as the first element of `array`, on its own
 * line when the array spans lines.
 */
export function insertFirstElement(
  source: string,
  array: ArrayExpression,
  element: string,
  comments: ReadonlyArray<Span>,
): string {
  return insertFirstEntry(source, array, array.elements[0]?.start, element, comments);
}

/** `value` as a string literal in `quote`. */
export function stringLiteral(value: string, quote: ConfigSource['quote']): string {
  const escaped = value.replaceAll('\\', String.raw`\\`).replaceAll(quote, `\\${quote}`);
  return `${quote}${escaped}${quote}`;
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
  const { objects, comments } = parseConfig(file, source);
  if (objects.length !== 1 || propertyValues(objects, key).length > 0) {
    return undefined;
  }
  return insertFirstProperty(source, objects[0], `${key}: ${value}`, comments);
}
